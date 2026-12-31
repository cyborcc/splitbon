import { describe, expect, it } from 'vitest';
import { cospendBalances, parseCospendCsv } from './cospend-csv';

const file = (bills: string[], members = ['Ann,1', 'Bob,1']) =>
  [
    'name,weight,active,color',
    ...members,
    '',
    'what,amount,date,timestamp,payer_name,payer_weight,payer_active,owers,categoryid,comment,deleted',
    ...bills,
    '',
    'categoryname,categoryid',
    'Misc,1',
  ].join('\n');

const bill = (amount: string, payer: string, owers: string, category = '0', deleted = '0', what = 'x') =>
  `${what},${amount},2025-05-01,1746090000,${payer},1,1,"${owers}",${category},,${deleted}`;

describe('parseCospendCsv', () => {
  it('splits expenses and evens out single cents over several bills', () => {
    const p = parseCospendCsv(file([bill('0.01', 'Ann', 'Ann, Bob'), bill('0.01', 'Ann', 'Ann, Bob')]));
    expect(cospendBalances(p)).toEqual({ Ann: 1, Bob: -1 });
  });

  it('turns reimbursements into payments and skips deleted bills', () => {
    const p = parseCospendCsv(
      file([bill('10', 'Ann', 'Ann, Bob', '-1'), bill('5', 'Bob', 'Ann', '-11'), bill('99', 'Ann', 'Bob', '0', '1')]),
    );
    expect(p.expenses).toHaveLength(1);
    expect(p.expenses[0]!.category).toBe('food');
    expect(p.payments).toHaveLength(1);
    expect(p.skipped).toEqual({ deleted: 1, invalid: 0 });
    expect(cospendBalances(p)).toEqual({ Ann: 0, Bob: 0 });
  });

  it('respects member weights and quoted titles', () => {
    const p = parseCospendCsv(file([bill('9', 'Ann', 'Ann, Bob', '0', '0', '"a, ""b"""')], ['Ann,2', 'Bob,1']));
    expect(p.expenses[0]).toMatchObject({ title: 'a, "b"', equal: false });
    expect(p.expenses[0]!.shares.map((s) => s.cents)).toEqual([600, 300]);
  });

  it('rejects other CSV files', () => {
    expect(() => parseCospendCsv('a,b\n1,2')).toThrow();
  });
});
