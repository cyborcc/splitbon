'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { FileUp } from 'lucide-react';
import { useRouter } from '@/i18n/navigation';
import { trpc } from '@/lib/trpc';
import { parseCospendCsv, type CospendProject } from '@/lib/cospend-csv';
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

export function CospendImport() {
  const t = useTranslations('groups.cospend');
  const router = useRouter();
  const [csv, setCsv] = useState('');
  const [project, setProject] = useState<CospendProject | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [name, setName] = useState('');
  const [me, setMe] = useState('');
  const importCospend = trpc.groups.importCospend.useMutation({
    onSuccess: ({ id }) => router.push(`/groups/${id}`),
  });

  async function choose(file: File | undefined) {
    setProject(null);
    setInvalid(false);
    importCospend.reset();
    if (!file) return;
    const text = await file.text();
    try {
      const parsed = parseCospendCsv(text);
      setCsv(text);
      setProject(parsed);
      setMe(parsed.members[0] ?? '');
      setName(file.name.replace(/(_\d{4}-\d{2}-\d{2})?\.csv$/i, '').slice(0, 100));
    } catch {
      setInvalid(true);
    }
  }

  return (
    <Dialog>
      <DialogTrigger render={<Button variant="outline" />}>
        <FileUp className="mr-2 h-4 w-4" />
        {t('button')}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('hint')}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (project) importCospend.mutate({ csv, name: name.trim(), me });
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="cospend-file">{t('file')}</Label>
            <Input id="cospend-file" type="file" accept=".csv,text/csv" onChange={(e) => choose(e.target.files?.[0])} />
          </div>
          {invalid && <p className="text-sm text-destructive">{t('invalid')}</p>}
          {project && (
            <>
              <p className="text-sm text-muted-foreground">
                {t('summary', {
                  expenses: project.expenses.length,
                  payments: project.payments.length,
                  skipped: project.skipped.deleted + project.skipped.invalid,
                })}
              </p>
              <div className="space-y-1">
                <Label htmlFor="cospend-name">{t('name')}</Label>
                <Input
                  id="cospend-name"
                  value={name}
                  maxLength={100}
                  required
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="cospend-me">{t('me')}</Label>
                <select
                  id="cospend-me"
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                  value={me}
                  onChange={(e) => setMe(e.target.value)}
                >
                  {project.members.map((member) => (
                    <option key={member}>{member}</option>
                  ))}
                </select>
              </div>
              {importCospend.error && <p className="text-sm text-destructive">{t('failed')}</p>}
              <Button type="submit" disabled={importCospend.isPending || !name.trim()}>
                {t('submit')}
              </Button>
            </>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
