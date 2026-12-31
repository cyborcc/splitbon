'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { CalendarPlus } from 'lucide-react';
import { useRouter } from '@/i18n/navigation';
import { trpc } from '@/lib/trpc';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';

/** "Flat 2026" becomes "Flat 2027"; names without a year get the coming one appended. */
function nextName(name: string): string {
  const year = /(?<!\d)20\d\d(?!\d)/;
  return year.test(name) ? name.replace(year, (y) => String(Number(y) + 1)) : `${name} ${new Date().getFullYear() + 1}`;
}

export function NextPeriod({ groupId, groupName }: { groupId: string; groupName: string }) {
  const t = useTranslations('groups.nextPeriod');
  const router = useRouter();
  const [name, setName] = useState(() => nextName(groupName).slice(0, 100));
  const [carryOver, setCarryOver] = useState(true);
  const [archive, setArchive] = useState(true);
  const utils = trpc.useUtils();
  const start = trpc.groups.startNextPeriod.useMutation({
    onSuccess: async ({ id }) => {
      await utils.invalidate();
      router.push(`/groups/${id}`);
    },
  });

  return (
    <Dialog>
      <DialogTrigger render={<Button variant="outline" />}>
        <CalendarPlus className="mr-2 h-4 w-4" />
        {t('button')}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('button')}</DialogTitle>
          <DialogDescription>{t('hint')}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            start.mutate({ groupId, name: name.trim(), carryOver, archive });
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="next-name">{t('name')}</Label>
            <Input id="next-name" value={name} maxLength={100} required onChange={(e) => setName(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={carryOver} onChange={(e) => setCarryOver(e.target.checked)} />
            {t('carry')}
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={archive} onChange={(e) => setArchive(e.target.checked)} />
            {t('archive')}
          </label>
          {start.error && <p className="text-sm text-destructive">{t('failed')}</p>}
          <Button type="submit" disabled={start.isPending || start.isSuccess || !name.trim()}>
            {t('submit')}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
