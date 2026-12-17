// Compare, in a drawn table's inspector: the differences with the other version shown where they
// apply (each column, field, index and foreign key of the panel), plus a banner naming both versions
// with either one's DDL.

import { KeyRound } from 'lucide-react';
import { useMemo, useState } from 'react';
import { mergedColumns, type ChangeKind, type FieldChange, type MergedColumn, type TableDiff } from '../analysis/diff';
import type { Index, Relation, Schema, Table } from '../model/types';
import { tableDDL } from '../sql/generator';
import { useDiff, useDiffMarks } from '../store/derived';
import { useStore } from '../store/store';
import { CodeEditor } from './CodeEditor';

export interface TableCompareInfo {
  /** The name of the loaded version. */
  other: string;
  /** The drawing is the newer version (so the loaded one is the older). */
  drawnNewer: boolean;
  /** The table's diff; undefined when it's the same in both versions. */
  td?: TableDiff;
  /** Drawn column id → how it differs. */
  byCol: Map<string, MergedColumn>;
  /** Columns only the other version has, by the drawn column they come before (`''`: after the last one). */
  absentBefore: Map<string, MergedColumn[]>;
  /** Drawn index ids that differ, and the indexes only the other version has. */
  ownIndexes: Set<string>;
  otherIndexes: Index[];
  /** How the drawn indexes in `ownIndexes` differ, and the indexes in `otherIndexes`. */
  ownIndexKind: ChangeKind;
  otherKind: ChangeKind;
  /** Drawn foreign key ids that differ, and the foreign keys of this table only the other version has. */
  relKinds: Map<string, ChangeKind>;
  otherRels: OtherRel[];
}

/** A foreign key only the other version has, named with that version's tables and columns. */
export interface OtherRel {
  rel: Relation;
  /** This table holds the foreign key (else it's the one referenced). */
  outgoing: boolean;
  /** "col → table.col" for an outgoing one, "table.col" for an incoming one, like the drawn rows. */
  label: string;
}

const tkey = (t: Table) => `${t.schema ?? ''}.${t.name}`;

/** How the drawn table `id` differs from the loaded version, or null outside Compare. */
export function useTableCompare(id: string): TableCompareInfo | null {
  const base = useStore((s) => s.diffBase);
  const schema = useStore((s) => s.schema);
  const diff = useDiff();
  const marks = useDiffMarks();
  return useMemo(() => {
    if (!base || !diff || !marks) return null;
    const drawnNewer = !base.newer;
    const own = drawnNewer ? 'current' : 'base';
    const td = diff.tables.find((t) => t[own]?.id === id);
    const byCol = new Map<string, MergedColumn>();
    const absentBefore = new Map<string, MergedColumn[]>();
    let pending: MergedColumn[] = [];
    if (td?.kind === 'changed') {
      for (const r of mergedColumns(td.base, td.current)) {
        const col = r[own];
        if (!col) {
          pending.push(r);
          continue;
        }
        byCol.set(col.id, r);
        if (pending.length) absentBefore.set(col.id, pending);
        pending = [];
      }
      if (pending.length) absentBefore.set('', pending);
    }
    const ownIdx = (drawnNewer ? td?.indexesAdded : td?.indexesRemoved) ?? [];
    const otherIdx = (drawnNewer ? td?.indexesRemoved : td?.indexesAdded) ?? [];
    // the table as the other version has it; looked up by name too, as a table can gain or lose
    // a foreign key without any change of its own
    const drawn = schema.tables.find((t) => t.id === id);
    const otherTable = td?.[drawnNewer ? 'base' : 'current'] ?? (drawn && base.schema.tables.find((t) => tkey(t) === tkey(drawn)));
    const otherRels = otherTable
      ? (drawnNewer ? diff.relationsRemoved : diff.relationsAdded)
          .filter((r) => r.rel.from.table === otherTable.id || r.rel.to.table === otherTable.id)
          .map(({ rel }) => {
            const outgoing = rel.from.table === otherTable.id;
            return { rel, outgoing, label: outgoing ? `${colName(base.schema, rel.from.table, rel.from.columns[0])} → ${endName(base.schema, rel.to.table, rel.to.columns[0])}` : endName(base.schema, rel.from.table, rel.from.columns[0]) };
          })
      : [];
    return {
      other: base.name,
      drawnNewer,
      td,
      byCol,
      absentBefore,
      ownIndexes: new Set(ownIdx.map((i) => i.id)),
      otherIndexes: otherIdx,
      ownIndexKind: drawnNewer ? 'added' : 'removed',
      otherKind: drawnNewer ? 'removed' : 'added',
      relKinds: marks.relations,
      otherRels,
    };
  }, [base, schema, diff, marks, id]);
}

const colName = (s: Schema, tid: string, cid: string) => s.tables.find((t) => t.id === tid)?.columns.find((c) => c.id === cid)?.name ?? '?';
const endName = (s: Schema, tid: string, cid: string) => `${s.tables.find((t) => t.id === tid)?.name ?? '?'}.${colName(s, tid, cid)}`;

/** The loaded version's value of a changed field (changes run older → newer). */
export const otherValue = (cmp: TableCompareInfo, ch: FieldChange) => (cmp.drawnNewer ? ch.before : ch.after);

/** "in pasted: varchar(200)" under a field whose value differs in the loaded version. */
export function OtherValue({ cmp, change }: { cmp: TableCompareInfo; change?: FieldChange }) {
  if (!change) return null;
  return (
    <div className="col-other" title={`${change.field} in ${cmp.other}, the ${cmp.drawnNewer ? 'older' : 'newer'} version`}>
      <span className="col-other-src">{cmp.drawnNewer ? 'was' : 'becomes'}</span>
      <span className={`mono col-other-val ${cmp.drawnNewer ? 'is-old' : 'is-new'}`}>{otherValue(cmp, change)}</span>
      <span className="col-other-in">in {cmp.other}</span>
    </div>
  );
}

/** Fields whose values name themselves (NOT NULL, UNIQUE…), so they need no label. */
const SELF_EXPLAINED = new Set(['null', 'unique', 'primary key']);

/** Under a column row: what the loaded version has instead, or that it lacks the column. */
export function ColumnDiffNote({ cmp, row }: { cmp: TableCompareInfo; row: MergedColumn }) {
  if (row.kind === 'same') return null;
  if (row.kind !== 'changed') {
    return (
      <div className="col-other">
        <span className="col-other-src">{row.kind === 'added' ? 'new' : 'dropped'}</span>
        <span className="col-other-in">not in {cmp.other}</span>
      </div>
    );
  }
  return (
    <div className="col-other" title={`In ${cmp.other}, the ${cmp.drawnNewer ? 'older' : 'newer'} version`}>
      <span className="col-other-src">{cmp.drawnNewer ? 'was' : 'becomes'}</span>
      {row.changes.map((ch) => (
        <span key={ch.field} className="col-other-pair">
          {!SELF_EXPLAINED.has(ch.field) && <span className="col-other-k">{ch.field}</span>}
          <span className={`mono col-other-val ${cmp.drawnNewer ? 'is-old' : 'is-new'}`}>{otherValue(cmp, ch)}</span>
        </span>
      ))}
      <span className="col-other-in">in {cmp.other}</span>
    </div>
  );
}

/** A column only the loaded version has, read-only among the drawn ones. */
export function AbsentColumn({ cmp, row }: { cmp: TableCompareInfo; row: MergedColumn }) {
  const c = (row.base ?? row.current)!;
  return (
    <div className={`col col-absent cmp-${row.kind}`} title={`Only in ${cmp.other}: not part of this drawing`}>
      <div className="col-row">
        <span className={`icon-btn sm ${c.pk ? 'pk-on' : 'muted'}`}>
          <KeyRound size={13} />
        </span>
        <span className="mono col-name ellipsis">{c.name}</span>
        <span className="mono col-type ellipsis">{c.type}</span>
        <span className={`flag ${!c.nullable ? 'is-on' : ''}`}>NN</span>
        <span className={`flag ${c.unique ? 'is-on' : ''}`}>U</span>
        <span className="icon-btn sm" />
      </div>
      <div className="col-other">
        <span className="col-other-src">{row.kind === 'added' ? 'new' : 'dropped'}</span>
        <span className="col-other-in">only in {cmp.other}</span>
      </div>
    </div>
  );
}

/** Under a drawn index or foreign key the other version lacks, or in the card of one only it has: "new · only in pasted". */
export function PresenceNote({ cmp, kind, own }: { cmp: TableCompareInfo; kind: ChangeKind; own: boolean }) {
  return (
    <div className="col-other">
      <span className="col-other-src">{kind === 'added' ? 'new' : kind === 'removed' ? 'dropped' : 'changed'}</span>
      <span className="col-other-in">{own ? 'not in' : 'only in'} {cmp.other}</span>
    </div>
  );
}

/** An index only the loaded version has, read-only below the drawn ones. */
export function AbsentIndex({ cmp, ix }: { cmp: TableCompareInfo; ix: Index }) {
  return (
    <div className={`index-card col-absent cmp-${cmp.otherKind}`} title={`Only in ${cmp.other}: not part of this drawing`}>
      <div className="row">
        <span className="mono grow ellipsis ix-absent-name">{ix.name}</span>
        <span className={`flag ${ix.unique ? 'is-on' : ''}`}>U</span>
      </div>
      <div className="mono small ix-absent-def">
        {ix.method ?? 'btree'} ({ix.columns.join(', ')}){ix.where ? ` WHERE ${ix.where}` : ''}
      </div>
      <PresenceNote cmp={cmp} kind={cmp.otherKind} own={false} />
    </div>
  );
}

/** A foreign key of this table only the loaded version has, read-only below the drawn ones. */
export function AbsentRel({ cmp, r }: { cmp: TableCompareInfo; r: OtherRel }) {
  return (
    <div className={`rel-row col-absent cmp-${cmp.otherKind}`} title={`Only in ${cmp.other}: not part of this drawing`}>
      <span className="mono ellipsis">{r.label}</span>
      <span className="mono small muted">{r.rel.onDelete}</span>
      <PresenceNote cmp={cmp} kind={cmp.otherKind} own={false} />
    </div>
  );
}

/** The banner at the top of the panel: which version is which, what changed, and either version's DDL. */
export function CompareBanner({ cmp }: { cmp: TableCompareInfo }) {
  const schema = useStore((s) => s.schema);
  const base = useStore((s) => s.diffBase);
  const [ddl, setDdl] = useState<'older' | 'newer' | null>(null);
  const { td, drawnNewer, other } = cmp;
  const role = drawnNewer ? 'newer' : 'older';
  if (!td) return <div className="cmp-banner small">Same in {other}: nothing changed on this table.</div>;
  if (td.kind !== 'changed')
    return (
      <div className={`cmp-banner small cmp-${td.kind}`}>
        Only in this drawing, the {role} version: {other} has no table {td.name}.
      </div>
    );
  const counts = { added: 0, removed: 0, changed: 0 };
  for (const r of cmp.byCol.values()) if (r.kind !== 'same') counts[r.kind]++;
  for (const rs of cmp.absentBefore.values()) for (const r of rs) if (r.kind !== 'same') counts[r.kind]++;
  const older = drawnNewer ? base!.schema : schema;
  const newer = drawnNewer ? schema : base!.schema;
  return (
    <div className="cmp-banner cmp-changed">
      <div className="small">
        Editing this drawing, the <b>{role}</b> version. Values of <b>{other}</b> show under each field that differs.
      </div>
      <div className="cmp-counts small">
        {counts.added > 0 && <span className="d-added">+{counts.added} col</span>}
        {counts.removed > 0 && <span className="d-removed">−{counts.removed} col</span>}
        {counts.changed > 0 && <span className="d-changed">~{counts.changed} changed</span>}
        {(td.indexesAdded.length > 0 || td.indexesRemoved.length > 0) && <span className="d-changed">indexes</span>}
        {td.commentChanged && <span className="d-changed">comment</span>}
        {td.pkOrderChanged && <span className="d-changed">key order</span>}
        <span className="grow" />
        <button className={`btn sm ${ddl === 'older' ? 'is-on' : ''}`} onClick={() => setDdl(ddl === 'older' ? null : 'older')} title={`CREATE TABLE in ${drawnNewer ? other : 'this drawing'}`}>
          Older DDL
        </button>
        <button className={`btn sm ${ddl === 'newer' ? 'is-on' : ''}`} onClick={() => setDdl(ddl === 'newer' ? null : 'newer')} title={`CREATE TABLE in ${drawnNewer ? 'this drawing' : other}`}>
          Newer DDL
        </button>
      </div>
      {ddl && <CodeEditor value={ddl === 'older' ? tableDDL(td.base!, older) : tableDDL(td.current!, newer)} readOnly className="code-small" />}
    </div>
  );
}
