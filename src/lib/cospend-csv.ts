// Reads a Cospend (Nextcloud) project export. The file has blank-line separated
// sections: members, bills, categories, payment modes.

export type CospendShare = { member: string; cents: number };

export type CospendExpense = {
  title: string;
  comment: string;
  cents: number;
  date: Date;
  payer: string;
  category: string | null;
  equal: boolean;
  shares: CospendShare[];
};

export type CospendPayment = { from: string; to: string; cents: number; date: Date; note: string };

export type CospendProject = {
  members: string[];
  expenses: CospendExpense[];
  payments: CospendPayment[];
  skipped: { deleted: number; invalid: number };
};

const REIMBURSEMENT = '-11';

// Cospend's built-in category ids that have a matching preset here.
const CATEGORIES: Record<string, string> = {
  '-1': 'food', // grocery
  '-2': 'drinks', // bar / party
  '-12': 'food', // restaurant
  '-13': 'accommodation',
  '-14': 'transport',
  '-15': 'activities', // sport
};

/** RFC 4180 rows; quoted fields may contain commas, quotes and line breaks. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (c !== '\r') field += c;
  }
  if (field || row.length) rows.push([...row, field]);
  return rows;
}

function sections(rows: string[][]): Record<string, string>[][] {
  const result: Record<string, string>[][] = [];
  let header: string[] | null = null;
  for (const row of rows) {
    if (row.every((cell) => cell === '')) {
      header = null;
    } else if (!header) {
      header = row;
      result.push([]);
    } else {
      const names = header;
      result[result.length - 1]!.push(Object.fromEntries(names.map((name, i) => [name, row[i] ?? ''])));
    }
  }
  return result;
}

export function parseCospendCsv(text: string): CospendProject {
  const all = sections(parseCsv(text.replace(/^\uFEFF/, '')));
  const memberRows = all.find((s) => s[0] && 'weight' in s[0] && 'name' in s[0]);
  const bills = all.find((s) => s[0] && 'owers' in s[0] && 'payer_name' in s[0]);
  if (!memberRows || !bills) throw new Error('not a Cospend project export');

  const weights = new Map(memberRows.map((m) => [m.name!.trim(), Number(m.weight) || 1]));
  const project: CospendProject = {
    members: [...weights.keys()],
    expenses: [],
    payments: [],
    skipped: { deleted: 0, invalid: 0 },
  };
  // Rounding difference carried per member, so single cents even out over all bills.
  const carry = new Map<string, number>(project.members.map((m) => [m, 0]));

  for (const bill of bills) {
    if (bill.deleted === '1') {
      project.skipped.deleted++;
      continue;
    }
    const cents = Math.round(Number(bill.amount) * 100);
    const payer = bill.payer_name!.trim();
    const owers = [
      ...new Set(
        bill
          .owers!.split(',')
          .map((n) => n.trim())
          .filter(Boolean),
      ),
    ];
    const date = bill.timestamp ? new Date(Number(bill.timestamp) * 1000) : new Date(`${bill.date}T12:00:00Z`);
    if (
      !(cents > 0) ||
      Number.isNaN(date.getTime()) ||
      !weights.has(payer) ||
      !owers.length ||
      !owers.every((o) => weights.has(o))
    ) {
      project.skipped.invalid++;
      continue;
    }
    const title = (bill.what ?? '').trim().slice(0, 200) || 'Cospend';
    if (bill.categoryid === REIMBURSEMENT && owers.length === 1 && owers[0] !== payer) {
      project.payments.push({ from: payer, to: owers[0]!, cents, date, note: title });
      continue;
    }
    const total = owers.reduce((sum, o) => sum + weights.get(o)!, 0);
    const parts = owers.map((member) => {
      const exact = (cents * weights.get(member)!) / total;
      return { member, exact, cents: Math.floor(exact) };
    });
    let rest = cents - parts.reduce((sum, p) => sum + p.cents, 0);
    const owed = (p: (typeof parts)[number]) => p.exact - p.cents + carry.get(p.member)!;
    for (const part of [...parts].sort((a, b) => owed(b) - owed(a))) {
      if (rest-- <= 0) break;
      part.cents++;
    }
    for (const p of parts) carry.set(p.member, carry.get(p.member)! + p.exact - p.cents);

    project.expenses.push({
      title,
      comment: (bill.comment ?? '').trim().slice(0, 1000),
      cents,
      date,
      payer,
      category: CATEGORIES[bill.categoryid ?? ''] ?? null,
      equal: new Set(owers.map((o) => weights.get(o))).size === 1,
      shares: parts.map((p) => ({ member: p.member, cents: p.cents })),
    });
  }
  return project;
}

/** Balance per member in cents: positive means the others owe this person. */
export function cospendBalances(project: CospendProject): Record<string, number> {
  const balance: Record<string, number> = Object.fromEntries(project.members.map((m) => [m, 0]));
  for (const e of project.expenses) {
    balance[e.payer]! += e.cents;
    for (const s of e.shares) balance[s.member]! -= s.cents;
  }
  for (const p of project.payments) {
    balance[p.from]! += p.cents;
    balance[p.to]! -= p.cents;
  }
  return balance;
}
