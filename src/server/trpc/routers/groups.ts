import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { SplitMode, type PrismaClient } from '@/generated/prisma/client';
import { createTRPCRouter, protectedProcedure, groupMemberProcedure } from '../init';
import { stripUndefined } from '../../lib/strip-undefined';
import { parseCospendCsv } from '../../../lib/cospend-csv';
import { computeBalances, simplifyDebts } from '../../lib/balance-calculator';

export const groupsRouter = createTRPCRouter({
  list: protectedProcedure.query(async ({ ctx }) => {
    const groups = await ctx.db.group.findMany({
      where: {
        members: { some: { userId: ctx.user.id } },
        archivedAt: null,
      },
      take: 200,
      include: {
        members: {
          include: {
            user: {
              select: { id: true, name: true, email: true, image: true, isPlaceholder: true, placeholderName: true },
            },
          },
        },
        _count: { select: { expenses: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return groups;
  }),

  listArchived: protectedProcedure.query(async ({ ctx }) => {
    const groups = await ctx.db.group.findMany({
      where: {
        members: { some: { userId: ctx.user.id } },
        archivedAt: { not: null },
      },
      take: 200,
      include: {
        members: {
          include: {
            user: {
              select: { id: true, name: true, email: true, image: true, isPlaceholder: true, placeholderName: true },
            },
          },
        },
        _count: { select: { expenses: true } },
      },
      orderBy: { archivedAt: 'desc' },
    });
    return groups;
  }),

  get: groupMemberProcedure.query(async ({ ctx, input }) => {
    const group = await ctx.db.group.findUnique({
      where: { id: input.groupId },
      include: {
        members: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                image: true,
                isPlaceholder: true,
                placeholderName: true,
                venmoUsername: true,
                paypalEmail: true,
                paypalMeName: true,
                iban: true,
                ibanHolder: true,
              },
            },
          },
        },
      },
    });
    if (!group) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Group not found' });
    }
    return group;
  }),

  /**
   * Currencies of the group's latest expenses other than the group currency, newest first.
   * The currency of the trip country comes first, so the selectors can offer it right after the group currency.
   */
  recentCurrencies: groupMemberProcedure.query(async ({ ctx, input }) => {
    const group = await ctx.db.group.findUnique({ where: { id: input.groupId }, select: { currency: true } });
    const rows = await ctx.db.expense.findMany({
      where: { groupId: input.groupId },
      orderBy: { createdAt: 'desc' },
      select: { currency: true },
      take: 100,
    });
    const own = (group?.currency ?? '').toUpperCase();
    const out: string[] = [];
    for (const { currency } of rows) {
      const code = currency.toUpperCase();
      if (code !== own && !out.includes(code)) out.push(code);
    }
    return out;
  }),

  // Creates a new group from a Cospend export. The caller is one of the members,
  // everybody else becomes a placeholder that can be merged with a real account later.
  importCospend: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(100),
        csv: z.string().min(1).max(900_000),
        me: z.string().min(1).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      let project: ReturnType<typeof parseCospendCsv>;
      try {
        project = parseCospendCsv(input.csv);
      } catch {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Not a Cospend project export' });
      }
      if (!project.members.includes(input.me)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Unknown member' });
      }
      if (project.members.length > 50 || project.expenses.length + project.payments.length > 5000) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Project is too large' });
      }
      const { randomUUID } = await import('crypto');

      return ctx.db.$transaction(
        async (tx) => {
          const group = await tx.group.create({
            data: {
              name: input.name,
              currency: 'EUR',
              members: { create: { userId: ctx.user.id, role: 'OWNER' } },
            },
          });
          const ids = new Map<string, string>([[input.me, ctx.user.id]]);
          for (const member of project.members) {
            if (member === input.me) continue;
            // One placeholder per person across several imported years.
            const user =
              (await tx.user.findFirst({
                where: { isPlaceholder: true, createdByUserId: ctx.user.id, placeholderName: member },
              })) ??
              (await tx.user.create({
                data: {
                  email: `placeholder-${randomUUID()}@placeholder.local`,
                  name: member,
                  isPlaceholder: true,
                  placeholderName: member,
                  createdByUserId: ctx.user.id,
                },
              }));
            await tx.groupMember.create({ data: { userId: user.id, groupId: group.id } });
            ids.set(member, user.id);
          }

          for (const e of project.expenses) {
            await tx.expense.create({
              data: {
                groupId: group.id,
                title: e.title,
                ...(e.comment ? { description: e.comment } : {}),
                amount: e.cents,
                currency: 'EUR',
                ...(e.category ? { category: e.category } : {}),
                expenseDate: e.date,
                paidById: ids.get(e.payer)!,
                addedById: ctx.user.id,
                splitMode: e.equal ? SplitMode.EQUAL : SplitMode.EXACT,
                shares: { create: e.shares.map((s) => ({ userId: ids.get(s.member)!, amount: s.cents, shares: 1 })) },
              },
            });
          }
          for (const p of project.payments) {
            await tx.settlement.create({
              data: {
                groupId: group.id,
                fromId: ids.get(p.from)!,
                toId: ids.get(p.to)!,
                amount: p.cents,
                currency: 'EUR',
                note: p.note,
                settledAt: p.date,
              },
            });
          }
          return { id: group.id };
        },
        { timeout: 60_000 },
      );
    }),

  // Follow-up group with the same members. Open debts can be moved over: they are
  // settled in the old group and booked in the new one, so they count only once.
  startNextPeriod: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        name: z.string().min(1).max(100),
        carryOver: z.boolean(),
        archive: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.membership.role === 'MEMBER') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only admins and owners can start a new period' });
      }

      return ctx.db.$transaction(
        async (tx) => {
          const old = await tx.group.findUnique({
            where: { id: input.groupId },
            include: { members: true },
          });
          if (!old || old.archivedAt) {
            throw new TRPCError({ code: 'BAD_REQUEST', message: 'Group is archived' });
          }

          const group = await tx.group.create({
            data: {
              name: input.name,
              currency: old.currency,
              emoji: old.emoji,
              simplifyDebts: old.simplifyDebts,
              ...(old.description ? { description: old.description } : {}),
              members: {
                create: old.members.map((m) => ({
                  userId: m.userId,
                  role: m.userId === ctx.user.id ? ('OWNER' as const) : m.role,
                })),
              },
            },
          });

          if (input.carryOver) {
            const [expenses, settlements] = await Promise.all([
              tx.expense.findMany({
                where: { groupId: old.id },
                select: {
                  paidById: true,
                  amount: true,
                  baseCurrencyAmount: true,
                  shares: { select: { userId: true, amount: true } },
                },
              }),
              tx.settlement.findMany({
                where: { groupId: old.id },
                select: { fromId: true, toId: true, amount: true, baseCurrencyAmount: true, canceledAt: true },
              }),
            ]);
            const members = new Set(old.members.map((m) => m.userId));
            for (const debt of simplifyDebts(computeBalances(expenses, settlements))) {
              // Debts of people who already left stay in the old group.
              if (!members.has(debt.from) || !members.has(debt.to)) continue;
              await tx.settlement.create({
                data: {
                  groupId: old.id,
                  fromId: debt.from,
                  toId: debt.to,
                  amount: debt.amount,
                  currency: old.currency,
                  note: `→ ${input.name}`,
                },
              });
              await tx.expense.create({
                data: {
                  groupId: group.id,
                  title: `↪ ${old.name}`.slice(0, 200),
                  amount: debt.amount,
                  currency: old.currency,
                  paidById: debt.to,
                  addedById: ctx.user.id,
                  splitMode: SplitMode.EXACT,
                  shares: { create: [{ userId: debt.from, amount: debt.amount, shares: 1 }] },
                },
              });
            }
          }

          if (input.archive) {
            await tx.group.update({ where: { id: old.id }, data: { archivedAt: new Date() } });
          }
          return { id: group.id };
        },
        { timeout: 60_000 },
      );
    }),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(100),
        description: z.string().max(500).optional(),
        currency: z
          .string()
          .length(3)
          .regex(/^[a-zA-Z]{3}$/)
          .transform((c) => c.toUpperCase())
          .default('USD'),
        emoji: z.string().max(4).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const group = await ctx.db.group.create({
        data: {
          ...stripUndefined(input),
          members: {
            create: {
              userId: ctx.user.id,
              role: 'OWNER',
            },
          },
        },
      });
      return group;
    }),

  update: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        name: z.string().min(1).max(100).optional(),
        description: z.string().max(500).optional(),
        currency: z
          .string()
          .length(3)
          .regex(/^[a-zA-Z]{3}$/)
          .transform((c) => c.toUpperCase())
          .optional(),
        emoji: z.string().max(4).optional(),
        simplifyDebts: z.boolean().optional(),
        tripStart: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .nullable()
          .optional(),
        tripEnd: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .nullable()
          .optional(),
        forecastFoodPerDay: z.number().int().min(0).max(100_000_000).nullable().optional(),
        forecastTransport: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
        forecastOther: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
        budgetTotal: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.membership.role === 'MEMBER') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only admins and owners can update groups' });
      }
      const { groupId, tripStart, tripEnd, ...rest } = input;
      const toDate = (d: string | null | undefined) =>
        d === undefined ? undefined : d === null ? null : new Date(`${d}T12:00:00Z`);
      const data = { ...rest, tripStart: toDate(tripStart), tripEnd: toDate(tripEnd) };

      if (data.currency) {
        const existing = await ctx.db.group.findUnique({
          where: { id: groupId },
          select: { currency: true },
        });
        if (existing && data.currency.toUpperCase() !== existing.currency.toUpperCase()) {
          const [expenseCount, settlementCount] = await Promise.all([
            ctx.db.expense.count({ where: { groupId }, take: 1 }),
            ctx.db.settlement.count({ where: { groupId }, take: 1 }),
          ]);
          if (expenseCount > 0 || settlementCount > 0) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                'Cannot change group currency after expenses or settlements have been recorded. Create a new group with the desired currency instead.',
            });
          }
        }
      }

      const group = await ctx.db.group.update({
        where: { id: groupId },
        data: stripUndefined(data),
      });
      return group;
    }),

  delete: groupMemberProcedure.input(z.object({ groupId: z.string() })).mutation(async ({ ctx, input }) => {
    if (ctx.membership.role !== 'OWNER') {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the owner can delete a group' });
    }
    await ctx.db.group.delete({ where: { id: input.groupId } });
    return { success: true };
  }),

  archive: groupMemberProcedure.input(z.object({ groupId: z.string() })).mutation(async ({ ctx, input }) => {
    if (ctx.membership.role === 'MEMBER') {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Only admins and owners can archive groups' });
    }
    const group = await ctx.db.group.update({
      where: { id: input.groupId },
      data: { archivedAt: new Date() },
    });
    await ctx.db.activityLog.create({
      data: {
        groupId: input.groupId,
        userId: ctx.user.id,
        type: 'GROUP_ARCHIVED',
        metadata: { name: group.name },
      },
    });
    return group;
  }),

  unarchive: groupMemberProcedure.input(z.object({ groupId: z.string() })).mutation(async ({ ctx, input }) => {
    if (ctx.membership.role === 'MEMBER') {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Only admins and owners can unarchive groups' });
    }
    const group = await ctx.db.group.update({
      where: { id: input.groupId },
      data: { archivedAt: null },
    });
    await ctx.db.activityLog.create({
      data: {
        groupId: input.groupId,
        userId: ctx.user.id,
        type: 'GROUP_UNARCHIVED',
        metadata: { name: group.name },
      },
    });
    return group;
  }),

  createInvite: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        email: z.string().email().optional(),
        placeholderUserId: z.string().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.placeholderUserId) {
        // Linking an invite to a placeholder hands the redeemer that
        // placeholder's financial history, so gate it like the other
        // placeholder operations (create/rename/merge are owner/admin-only).
        if (ctx.membership.role !== 'OWNER' && ctx.membership.role !== 'ADMIN') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only admins and owners can create placeholder-linked invites',
          });
        }
        const placeholder = await ctx.db.user.findUnique({
          where: { id: input.placeholderUserId },
          select: { isPlaceholder: true },
        });
        if (!placeholder?.isPlaceholder) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Not a placeholder user' });
        }
        const membership = await ctx.db.groupMember.findUnique({
          where: { userId_groupId: { userId: input.placeholderUserId, groupId: input.groupId } },
        });
        if (!membership) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Placeholder is not a member of this group' });
        }
      }
      const invite = await ctx.db.groupInvite.create({
        data: {
          groupId: input.groupId,
          ...(input.email !== undefined ? { email: input.email } : {}),
          ...(input.placeholderUserId !== undefined ? { placeholderUserId: input.placeholderUserId } : {}),
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
        },
      });
      return { token: invite.token };
    }),

  joinByInvite: protectedProcedure.input(z.object({ token: z.string() })).mutation(async ({ ctx, input }) => {
    const invite = await ctx.db.groupInvite.findUnique({
      where: { token: input.token },
    });
    if (!invite || invite.usedAt || invite.expiresAt < new Date()) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Invalid or expired invite' });
    }

    const existing = await ctx.db.groupMember.findUnique({
      where: {
        userId_groupId: { userId: ctx.user.id, groupId: invite.groupId },
      },
    });
    if (existing) {
      // Intentional: invite links are reusable for navigation purposes.
      // usedAt/usedById only track the first redemption that creates a membership.
      // An already-member user can still use the link to navigate to the group.
      return { groupId: invite.groupId, alreadyMember: true };
    }

    await ctx.db.$transaction([
      ctx.db.groupMember.create({
        data: { userId: ctx.user.id, groupId: invite.groupId },
      }),
      ctx.db.groupInvite.update({
        where: { id: invite.id },
        data: { usedAt: new Date(), usedById: ctx.user.id },
      }),
      ctx.db.activityLog.create({
        data: {
          groupId: invite.groupId,
          userId: ctx.user.id,
          type: 'MEMBER_JOINED',
        },
      }),
    ]);

    // Auto-merge placeholder if invite was linked to one. Re-validate at
    // redemption: the linked user must still be a placeholder member of this
    // group (it may have been merged, removed, or never have been valid).
    if (invite.placeholderUserId) {
      const placeholder = await ctx.db.user.findUnique({
        where: { id: invite.placeholderUserId },
        select: { isPlaceholder: true },
      });
      const placeholderMembership = placeholder?.isPlaceholder
        ? await ctx.db.groupMember.findUnique({
            where: {
              userId_groupId: { userId: invite.placeholderUserId, groupId: invite.groupId },
            },
          })
        : null;
      if (placeholder?.isPlaceholder && placeholderMembership) {
        await mergePlaceholderIntoUser(ctx.db, invite.placeholderUserId, ctx.user.id, invite.groupId);
      }
    }

    return { groupId: invite.groupId, alreadyMember: false };
  }),

  removeMember: groupMemberProcedure
    .input(z.object({ groupId: z.string(), userId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const isSelf = input.userId === ctx.user.id;
      const isAdmin = ctx.membership.role === 'OWNER' || ctx.membership.role === 'ADMIN';

      if (!isSelf && !isAdmin) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Cannot remove other members' });
      }

      const targetMember = await ctx.db.groupMember.findUnique({
        where: { userId_groupId: { userId: input.userId, groupId: input.groupId } },
      });
      if (!targetMember) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Member not found' });
      }
      if (targetMember.role === 'OWNER' && !isSelf) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Cannot remove the owner' });
      }

      const targetUser = await ctx.db.user.findUnique({
        where: { id: input.userId },
        select: { isPlaceholder: true },
      });

      if (targetUser?.isPlaceholder) {
        // Placeholder cleanup: redistribute shares, reassign expenses, then hard-delete the user
        await ctx.db.$transaction(async (tx) => {
          // 1. Redistribute expense shares to each expense's payer
          const shares = await tx.expenseShare.findMany({
            where: { userId: input.userId, expense: { groupId: input.groupId } },
            include: { expense: { select: { paidById: true } } },
          });

          for (const share of shares) {
            // If the placeholder was the payer, redistribute to the acting admin
            const payerId = share.expense.paidById === input.userId ? ctx.user.id : share.expense.paidById;

            const existing = await tx.expenseShare.findUnique({
              where: { expenseId_userId: { expenseId: share.expenseId, userId: payerId } },
            });
            if (existing) {
              await tx.expenseShare.update({
                where: { id: existing.id },
                data: { amount: existing.amount + share.amount },
              });
            } else {
              await tx.expenseShare.create({
                data: { expenseId: share.expenseId, userId: payerId, amount: share.amount },
              });
            }
            await tx.expenseShare.delete({ where: { id: share.id } });
          }

          // 2. Reassign expenses where the placeholder was payer or creator
          await tx.expense.updateMany({
            where: { paidById: input.userId, groupId: input.groupId },
            data: { paidById: ctx.user.id },
          });
          await tx.expense.updateMany({
            where: { addedById: input.userId, groupId: input.groupId },
            data: { addedById: ctx.user.id },
          });

          // 3. Delete settlements involving the placeholder in this group
          await tx.settlement.deleteMany({
            where: { groupId: input.groupId, OR: [{ fromId: input.userId }, { toId: input.userId }] },
          });

          // 4. Delete receipt item assignments for the placeholder
          await tx.receiptItemAssignment.deleteMany({ where: { userId: input.userId } });

          // 5. Delete any activity log entries for the placeholder
          await tx.activityLog.deleteMany({ where: { userId: input.userId } });

          // 6. Log the removal before deleting the user
          await tx.activityLog.create({
            data: {
              groupId: input.groupId,
              userId: ctx.user.id,
              type: 'MEMBER_LEFT',
              metadata: { removedUserId: input.userId, wasPlaceholder: true },
            },
          });

          // 7. Delete the placeholder user record (GroupMember cascades automatically)
          await tx.user.delete({ where: { id: input.userId } });
        });
      } else {
        // Real user — preserve financial history, just remove the membership
        await ctx.db.$transaction([
          ctx.db.groupMember.delete({ where: { id: targetMember.id } }),
          ctx.db.activityLog.create({
            data: {
              groupId: input.groupId,
              userId: ctx.user.id,
              type: 'MEMBER_LEFT',
              metadata: { removedUserId: input.userId },
            },
          }),
        ]);
      }

      return { success: true };
    }),

  addPlaceholder: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        name: z.string().min(1).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.membership.role === 'MEMBER') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only admins and owners can add placeholder members' });
      }

      const { randomUUID } = await import('crypto');
      const placeholderEmail = `placeholder-${randomUUID()}@placeholder.local`;

      const user = await ctx.db.user.create({
        data: {
          email: placeholderEmail,
          name: input.name,
          isPlaceholder: true,
          placeholderName: input.name,
          createdByUserId: ctx.user.id,
        },
      });

      await ctx.db.groupMember.create({
        data: { userId: user.id, groupId: input.groupId },
      });

      await ctx.db.activityLog.create({
        data: {
          groupId: input.groupId,
          userId: ctx.user.id,
          type: 'PLACEHOLDER_CREATED',
          metadata: { placeholderName: input.name, placeholderUserId: user.id },
        },
      });

      return { id: user.id, name: user.name, isPlaceholder: true };
    }),

  renamePlaceholder: groupMemberProcedure
    .input(z.object({ groupId: z.string(), placeholderUserId: z.string(), name: z.string().min(1).max(100) }))
    .mutation(async ({ ctx, input }) => {
      if (ctx.membership.role !== 'OWNER' && ctx.membership.role !== 'ADMIN') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only admins and owners can rename placeholder members' });
      }
      const user = await ctx.db.user.findUnique({ where: { id: input.placeholderUserId } });
      if (!user?.isPlaceholder) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'User is not a placeholder' });
      }
      const membership = await ctx.db.groupMember.findUnique({
        where: { userId_groupId: { userId: input.placeholderUserId, groupId: input.groupId } },
      });
      if (!membership) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Placeholder is not a member of this group' });
      }
      return ctx.db.user.update({
        where: { id: input.placeholderUserId },
        data: { placeholderName: input.name, name: input.name },
      });
    }),

  mergePlaceholder: groupMemberProcedure
    .input(
      z.object({
        groupId: z.string(),
        placeholderUserId: z.string(),
        realUserId: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.membership.role !== 'OWNER' && ctx.membership.role !== 'ADMIN') {
        throw new TRPCError({ code: 'FORBIDDEN' });
      }

      const placeholder = await ctx.db.user.findUnique({
        where: { id: input.placeholderUserId },
      });
      if (!placeholder?.isPlaceholder) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Not a placeholder user' });
      }

      const placeholderMember = await ctx.db.groupMember.findUnique({
        where: { userId_groupId: { userId: input.placeholderUserId, groupId: input.groupId } },
      });
      if (!placeholderMember) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Placeholder is not a member of this group' });
      }

      // Verify realUserId is a member of the same group
      const realUserMember = await ctx.db.groupMember.findUnique({
        where: {
          userId_groupId: { userId: input.realUserId, groupId: input.groupId },
        },
      });
      if (!realUserMember) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Target user is not a member of this group',
        });
      }

      await mergePlaceholderIntoUser(ctx.db, input.placeholderUserId, input.realUserId, input.groupId);

      return { success: true };
    }),
});

/**
 * Merge all references from a placeholder user into a real user, then delete the placeholder.
 */
async function mergePlaceholderIntoUser(
  db: PrismaClient,
  placeholderUserId: string,
  realUserId: string,
  groupId: string,
) {
  await db.$transaction(async (tx) => {
    // Hard guard: this helper reassigns financial history and may delete the
    // user row, so it must never run against a real (non-placeholder) account.
    const placeholder = await tx.user.findUnique({
      where: { id: placeholderUserId },
      select: { isPlaceholder: true },
    });
    if (!placeholder?.isPlaceholder) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Not a placeholder user' });
    }

    const groupExpenseIds = (
      await tx.expense.findMany({
        where: { groupId },
        select: { id: true },
      })
    ).map((e) => e.id);

    const shares = await tx.expenseShare.findMany({
      where: { userId: placeholderUserId, expenseId: { in: groupExpenseIds } },
    });
    for (const share of shares) {
      const existing = await tx.expenseShare.findUnique({
        where: { expenseId_userId: { expenseId: share.expenseId, userId: realUserId } },
      });
      if (existing) {
        await tx.expenseShare.update({
          where: { id: existing.id },
          data: { amount: existing.amount + share.amount },
        });
        await tx.expenseShare.delete({ where: { id: share.id } });
      } else {
        await tx.expenseShare.update({
          where: { id: share.id },
          data: { userId: realUserId },
        });
      }
    }

    const groupReceiptItemIds = (
      await tx.receiptItem.findMany({
        where: {
          receipt: {
            OR: [{ expense: { groupId } }, { groupId }],
          },
        },
        select: { id: true },
      })
    ).map((ri) => ri.id);
    if (groupReceiptItemIds.length > 0) {
      const placeholderAssignments = await tx.receiptItemAssignment.findMany({
        where: { userId: placeholderUserId, receiptItemId: { in: groupReceiptItemIds } },
      });
      for (const assignment of placeholderAssignments) {
        const existing = await tx.receiptItemAssignment.findFirst({
          where: { receiptItemId: assignment.receiptItemId, userId: realUserId },
        });
        if (existing) {
          await tx.receiptItemAssignment.delete({ where: { id: assignment.id } });
        } else {
          await tx.receiptItemAssignment.update({
            where: { id: assignment.id },
            data: { userId: realUserId },
          });
        }
      }
    }

    await tx.expense.updateMany({
      where: { paidById: placeholderUserId, groupId },
      data: { paidById: realUserId },
    });
    await tx.expense.updateMany({
      where: { addedById: placeholderUserId, groupId },
      data: { addedById: realUserId },
    });

    await tx.settlement.updateMany({
      where: { fromId: placeholderUserId, groupId },
      data: { fromId: realUserId },
    });
    await tx.settlement.updateMany({
      where: { toId: placeholderUserId, groupId },
      data: { toId: realUserId },
    });

    await tx.activityLog.updateMany({
      where: { userId: placeholderUserId, groupId },
      data: { userId: realUserId },
    });

    await tx.groupMember.deleteMany({
      where: { userId: placeholderUserId, groupId },
    });

    await tx.activityLog.create({
      data: {
        groupId,
        userId: realUserId,
        type: 'PLACEHOLDER_MERGED',
        metadata: { mergedPlaceholderId: placeholderUserId },
      },
    });

    const remainingMemberships = await tx.groupMember.count({
      where: { userId: placeholderUserId },
    });
    if (remainingMemberships === 0) {
      await tx.user.delete({ where: { id: placeholderUserId } });
    }
  });
}
