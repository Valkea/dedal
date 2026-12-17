// Schema health checks. Each issue can carry a quick fix that mutates an immer draft.

import { uid } from '../model/ids';
import { renameColumn, renameEnum } from '../model/rename';
import { primaryKey, tableRef, type IgnoredIssue, type Schema, type Table } from '../model/types';
import { baseTypeName, canonicalType, extensionForType, isBuiltinType, RESERVED } from '../sql/pg';

export type Severity = 'error' | 'warning' | 'info';

export interface Issue {
  id: string;
  rule: string;
  severity: Severity;
  message: string;
  tableId?: string;
  columnId?: string;
  /** What the issue is about, by name: how an ignored issue is recognised. */
  subject: IgnoredIssue;
  fix?: { label: string; apply: (draft: Schema) => void };
}

export const RULE_LABELS: Record<string, string> = {
  'no-columns': 'Empty tables',
  'duplicate-name': 'Duplicate names',
  'unknown-type': 'Unknown types',
  'missing-extension': 'Missing extensions',
  'fk-target-not-unique': 'FK targets not unique',
  'fk-type-mismatch': 'FK type mismatches',
  'fk-set-null-not-null': 'SET NULL on NOT NULL',
  'no-primary-key': 'Tables without primary key',
  'fk-missing-index': 'FK columns without index',
  'redundant-index': 'Redundant indexes',
  'unknown-index-column': 'Index on unknown column',
  'duplicate-enum-value': 'Duplicate enum values',
  'double-escaped-comment': 'Double-escaped comments',
  'mixed-case': 'Mixed-case identifiers',
  'reserved-word': 'Reserved words',
  'unused-enum': 'Unused enums',
  'orphan-table': 'Unconnected tables',
};

/** An index, or the index behind a primary key or unique constraint, as the checks see it. */
interface IndexLike {
  name: string;
  /** Entries as written: column names, or raw text for `a DESC`, `lower(a)`… */
  cols: string[];
  unique: boolean;
  /** Position in the table's indexes; -1 for a key or constraint. */
  pos: number;
  include: string[];
  method?: string;
  where?: string;
}

function indexLikes(t: Table): IndexLike[] {
  const out: IndexLike[] = [];
  const key = { unique: true, pos: -1, include: [] };
  const pk = primaryKey(t);
  if (pk.length) out.push({ ...key, cols: pk, name: 'PRIMARY KEY' });
  for (const c of t.columns) if (c.unique && !(c.pk && pk.length === 1)) out.push({ ...key, cols: [c.name], name: `UNIQUE(${c.name})` });
  for (const k of t.constraints) if (k.kind === 'unique' && k.columns) out.push({ ...key, cols: k.columns, name: k.name ?? `UNIQUE(${k.columns.join(', ')})` });
  t.indexes.forEach((i, pos) => out.push({ name: i.name, cols: i.columns, unique: i.unique, pos, include: i.include ?? [], method: i.method, where: i.where }));
  return out;
}

/** A B-tree over every row: the planner can use it for any condition on its leading columns. */
const isPlain = (p: IndexLike) => !p.where && (!p.method || p.method === 'btree');

/** `cols` are the first entries of `p`, in this order: a query on `cols` alone, or a sort by them, can use it. */
const leadsWith = (p: string[], cols: string[]) => p.length >= cols.length && cols.every((c, k) => p[k] === c);

/** `cols` are the first entries of `p`, in any order: enough for an equality lookup on all of them. */
function leadsWithSet(p: string[], cols: string[]): boolean {
  if (p.length < cols.length) return false;
  const lead = new Set(p.slice(0, cols.length));
  return cols.every((c) => lead.has(c));
}

/** `"My Col"` → My Col, `MyCol` → mycol, as PostgreSQL folds an unquoted name. */
const identName = (raw: string) => (raw.startsWith('"') ? raw.slice(1, -1).replace(/""/g, '"') : raw.toLowerCase());

const IDENT = String.raw`("(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;

/**
 * The column an index entry looks up, without its sort order or operator class: `a DESC` and
 * `a text_pattern_ops` → a. Undefined for an expression, or a COLLATE, which doesn't serve the column's `=`.
 */
function entryColumn(entry: string, colNames: Set<string>): string | undefined {
  if (colNames.has(entry)) return entry;
  const m = new RegExp(`^${IDENT}\\s+(.+)$`).exec(entry);
  if (!m) return undefined;
  const rest = m[2].toLowerCase().split(/\s+/);
  let k = 0;
  if (/^[a-z_][\w$.]*$/.test(rest[k]) && !['asc', 'desc', 'nulls', 'collate'].includes(rest[k])) k++; // operator class
  if (rest[k] === 'asc' || rest[k] === 'desc') k++;
  if (rest[k] === 'nulls' && (rest[k + 1] === 'first' || rest[k + 1] === 'last')) k += 2;
  return k === rest.length ? identName(m[1]) : undefined;
}

/** Drop parentheses around the whole of `s`: `((a))` → a, but `(a) AND (b)` stays. */
function unwrap(s: string): string {
  let t = s.trim();
  while (t.startsWith('(') && t.endsWith(')')) {
    let depth = 0;
    for (let k = 0; k < t.length - 1; k++) {
      if (t[k] === '(') depth++;
      else if (t[k] === ')') depth--;
      if (depth === 0) return t;
    }
    t = t.slice(1, -1).trim();
  }
  return t;
}

/** A partial index's WHERE holds for every row a lookup by `cols` can match: it is only `col IS NOT NULL` on those columns, joined by AND. */
function onlyNotNull(where: string, cols: string[]): boolean {
  return unwrap(where)
    .split(/\s+and\s+/i)
    .every((term) => {
      const m = new RegExp(`^${IDENT}\\s+is\\s+not\\s+null$`, 'i').exec(unwrap(term));
      return !!m && cols.includes(identName(m[1]));
    });
}

/** `p` lets PostgreSQL find rows by equality on all of `cols`, as joins and the foreign key's ON DELETE checks do. */
function servesLookup(p: IndexLike, cols: string[], colNames: Set<string>): boolean {
  if (p.method === 'hash' ? cols.length !== 1 : p.method && p.method !== 'btree') return false;
  if (p.where && !onlyNotNull(p.where, cols)) return false;
  return leadsWithSet(p.cols.map((e) => entryColumn(e, colNames) ?? ''), cols);
}

/** `p` answers every query `i` answers, `i` being a plain non-unique index: same leading entries in order, and its INCLUDE columns. */
function coversIndex(p: IndexLike, i: IndexLike): boolean {
  return isPlain(p) && leadsWith(p.cols, i.cols) && i.include.every((x) => p.cols.includes(x) || p.include.includes(x));
}

const sameList = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((x, k) => b[k] === x);

export function sameSubject(a: IgnoredIssue, b: IgnoredIssue): boolean {
  return a.rule === b.rule && a.table === b.table && a.index === b.index && a.enum === b.enum && sameList(a.columns, b.columns);
}

/** Issues split into those to show and those the schema ignores, plus ignore entries that match no issue any more. Errors can't be ignored. */
export function splitIgnored(issues: Issue[], ignored: IgnoredIssue[] = []): { active: Issue[]; ignored: Issue[]; stale: IgnoredIssue[] } {
  const active: Issue[] = [];
  const hidden: Issue[] = [];
  const used = new Set<IgnoredIssue>();
  for (const i of issues) {
    const hit = i.severity !== 'error' ? ignored.find((x) => sameSubject(x, i.subject)) : undefined;
    if (hit) {
      used.add(hit);
      hidden.push(i);
    } else active.push(i);
  }
  return { active, ignored: hidden, stale: ignored.filter((x) => !used.has(x)) };
}

export function ignoreIssue(d: Schema, subject: IgnoredIssue) {
  if (!(d.ignored ?? []).some((x) => sameSubject(x, subject))) d.ignored = [...(d.ignored ?? []), { ...subject }];
}

export function unignoreIssue(d: Schema, subject: IgnoredIssue) {
  d.ignored = (d.ignored ?? []).filter((x) => !sameSubject(x, subject));
  if (!d.ignored.length) delete d.ignored;
}

/** An ignore entry in words, for one whose issue is gone: `FK columns without index: orders(user_id)`. */
export function describeIgnored(x: IgnoredIssue): string {
  const what = x.enum ? `enum ${x.enum}` : `${x.table ?? ''}${x.index ? ` index ${x.index}` : ''}${x.columns?.length ? `(${x.columns.join(', ')})` : ''}`;
  return `${RULE_LABELS[x.rule] ?? x.rule}: ${what}`;
}

export function lintSchema(schema: Schema): Issue[] {
  const issues: Issue[] = [];
  const add = ({ subject, ...i }: Omit<Issue, 'id' | 'subject'> & { subject: Omit<IgnoredIssue, 'rule'> }) =>
    issues.push({ ...i, subject: { rule: i.rule, ...subject }, id: `${i.rule}:${i.tableId ?? ''}:${i.columnId ?? ''}:${issues.length}` });
  const byId = new Map(schema.tables.map((t) => [t.id, t]));
  const enumNames = new Set(schema.enums.map((e) => e.name));
  const extNames = new Set(schema.extensions.map((e) => e.name));
  const usedEnums = new Set<string>();
  const connected = new Set<string>();
  for (const r of schema.relations) {
    connected.add(r.from.table);
    connected.add(r.to.table);
  }

  const seenTables = new Map<string, string>();
  for (const t of schema.tables) {
    const k = `${t.schema ?? ''}.${t.name}`;
    const table = tableRef(t);
    if (seenTables.has(k)) add({ rule: 'duplicate-name', severity: 'error', message: `Table name "${t.name}" is used twice`, tableId: t.id, subject: { table } });
    seenTables.set(k, t.id);

    if (!t.columns.length) add({ rule: 'no-columns', severity: 'error', message: `${t.name} has no columns`, tableId: t.id, subject: { table } });
    else if (!t.columns.some((c) => c.pk))
      add({ rule: 'no-primary-key', severity: 'warning', message: `${t.name} has no primary key`, tableId: t.id, subject: { table } });

    const seenCols = new Set<string>();
    for (const c of t.columns) {
      const subject = { table, columns: [c.name] };
      if (seenCols.has(c.name)) add({ rule: 'duplicate-name', severity: 'error', message: `${t.name}.${c.name} is defined twice`, tableId: t.id, columnId: c.id, subject });
      seenCols.add(c.name);
      const base = baseTypeName(c.type);
      if (enumNames.has(base)) usedEnums.add(base);
      else if (!isBuiltinType(base)) {
        const ext = extensionForType(base);
        if (ext && !extNames.has(ext.name)) {
          add({
            rule: 'missing-extension',
            severity: 'error',
            message: `${t.name}.${c.name} uses ${base}, which needs the ${ext.label} extension`,
            tableId: t.id,
            columnId: c.id,
            subject,
            fix: { label: `Enable ${ext.label}`, apply: (d) => void (d.extensions.some((e) => e.name === ext.name) || d.extensions.push({ name: ext.name })) },
          });
        } else if (!ext) {
          add({ rule: 'unknown-type', severity: 'warning', message: `${t.name}.${c.name}: unknown type "${base}"`, tableId: t.id, columnId: c.id, subject });
        }
      }
      if (c.comment?.includes("''")) {
        add({
          rule: 'double-escaped-comment',
          severity: 'info',
          message: `${t.name}.${c.name} comment contains '' — probably escaped twice by an export`,
          tableId: t.id,
          columnId: c.id,
          subject,
          fix: {
            label: "Replace '' with '",
            apply: (d) => {
              const col = d.tables.find((x) => x.id === t.id)?.columns.find((x) => x.id === c.id);
              if (col?.comment) col.comment = col.comment.replace(/''/g, "'");
            },
          },
        });
      }
      if (/[A-Z]/.test(c.name)) {
        add({
          rule: 'mixed-case',
          severity: 'info',
          message: `${t.name}.${c.name} has upper-case letters, so it must always be double-quoted`,
          tableId: t.id,
          columnId: c.id,
          subject,
          fix: {
            label: `Rename to ${c.name.toLowerCase()}`,
            apply: (d) => {
              const tt = d.tables.find((x) => x.id === t.id);
              const col = tt?.columns.find((x) => x.id === c.id);
              if (tt && col) renameColumn(d, tt, col, col.name.toLowerCase());
            },
          },
        });
      }
      if (RESERVED.has(c.name.toLowerCase()))
        add({ rule: 'reserved-word', severity: 'info', message: `${t.name}.${c.name} is a reserved word in PostgreSQL`, tableId: t.id, columnId: c.id, subject });
    }
    if (RESERVED.has(t.name.toLowerCase())) add({ rule: 'reserved-word', severity: 'info', message: `Table name ${t.name} is a reserved word`, tableId: t.id, subject: { table } });
    if (t.comment?.includes("''")) {
      add({
        rule: 'double-escaped-comment',
        severity: 'info',
        message: `${t.name} comment contains '' — probably escaped twice by an export`,
        tableId: t.id,
        subject: { table },
        fix: {
          label: "Replace '' with '",
          apply: (d) => {
            const tt = d.tables.find((x) => x.id === t.id);
            if (tt?.comment) tt.comment = tt.comment.replace(/''/g, "'");
          },
        },
      });
    }

    // indexes
    const likes = indexLikes(t);
    const colNames = new Set(t.columns.map((c) => c.name));
    t.indexes.forEach((i, pos) => {
      for (const ic of [...i.columns, ...(i.include ?? [])]) {
        if (/^[A-Za-z_][\w$]*$/.test(ic) && !colNames.has(ic))
          add({ rule: 'unknown-index-column', severity: 'error', message: `Index ${i.name} references unknown column ${ic}`, tableId: t.id, subject: { table, index: i.name, columns: [ic] } });
      }
      const self = likes.find((p) => p.pos === pos)!;
      if (i.unique || !isPlain(self)) return;
      // a longer, unique or wider index serves every query this one does; of two identical ones, the first is kept
      const better = likes.find(
        (p) => p.pos !== pos && coversIndex(p, self) && (p.cols.length > self.cols.length || p.unique || p.include.length > self.include.length || (p.pos >= 0 && p.pos < pos)),
      );
      if (better) {
        const same = !better.unique && better.cols.length === self.cols.length && better.include.length === self.include.length;
        add({
          rule: 'redundant-index',
          severity: 'info',
          message: `${i.name} on ${t.name}(${i.columns.join(', ')}) ${same ? 'duplicates' : 'is already covered by'} ${better.name}`,
          tableId: t.id,
          subject: { table, index: i.name },
          fix: {
            label: `Drop ${i.name}`,
            apply: (d) => {
              const tt = d.tables.find((x) => x.id === t.id);
              if (tt) tt.indexes = tt.indexes.filter((x) => x.id !== i.id);
            },
          },
        });
      }
    });

    if (!connected.has(t.id) && schema.tables.length > 1)
      add({ rule: 'orphan-table', severity: 'info', message: `${t.name} has no relationships`, tableId: t.id, subject: { table } });
  }

  for (const r of schema.relations) {
    const from = byId.get(r.from.table);
    const to = byId.get(r.to.table);
    if (!from || !to) continue;
    const fcols = r.from.columns.map((id) => from.columns.find((c) => c.id === id)!).filter(Boolean);
    const tcols = r.to.columns.map((id) => to.columns.find((c) => c.id === id)!).filter(Boolean);
    const label = `${from.name}(${fcols.map((c) => c.name).join(', ')}) → ${to.name}`;
    const fnames = fcols.map((c) => c.name);
    const subject = { table: tableRef(from), columns: fnames };

    // PostgreSQL accepts a key or unique constraint on the referenced columns in any order
    const tnames = tcols.map((c) => c.name);
    const targetUnique = indexLikes(to).some((p) => p.unique && isPlain(p) && p.cols.length === tnames.length && leadsWithSet(p.cols, tnames));
    if (!targetUnique)
      add({ rule: 'fk-target-not-unique', severity: 'error', message: `${label}: referenced column(s) must be a primary key or unique`, tableId: from.id, subject });

    fcols.forEach((fc, i) => {
      const tc = tcols[i];
      if (!tc) return;
      if (canonicalType(fc.type) !== canonicalType(tc.type)) {
        add({
          rule: 'fk-type-mismatch',
          severity: 'warning',
          message: `${from.name}.${fc.name} is ${fc.type} but ${to.name}.${tc.name} is ${tc.type}`,
          tableId: from.id,
          columnId: fc.id,
          subject: { table: subject.table, columns: [fc.name] },
        });
      }
    });
    if (r.onDelete === 'SET NULL' && fcols.some((c) => !c.nullable))
      add({ rule: 'fk-set-null-not-null', severity: 'error', message: `${label}: ON DELETE SET NULL on a NOT NULL column`, tableId: from.id, subject });

    const colNames = new Set(from.columns.map((c) => c.name));
    if (fnames.length && !indexLikes(from).some((p) => servesLookup(p, fnames, colNames))) {
      add({
        rule: 'fk-missing-index',
        severity: 'warning',
        message: `${label}: no index starts with ${fnames.join(', ')} — joins and ON DELETE checks scan the table`,
        tableId: from.id,
        columnId: fcols[0].id,
        subject,
        fix: {
          label: 'Create index',
          apply: (d) => {
            const tt = d.tables.find((x) => x.id === from.id);
            if (!tt) return;
            const name = `idx_${tt.name}_${fnames.join('_')}`.toLowerCase();
            if (!tt.indexes.some((x) => x.name === name)) tt.indexes.push({ id: uid(), name, columns: [...fnames], unique: false });
          },
        },
      });
    }
  }

  for (const e of schema.enums) {
    const subject = { enum: e.name };
    if (new Set(e.values).size !== e.values.length) add({ rule: 'duplicate-enum-value', severity: 'error', message: `Enum ${e.name} has duplicate values`, subject });
    if (/[A-Z]/.test(e.name)) {
      add({
        rule: 'mixed-case',
        severity: 'info',
        message: `Enum ${e.name} has upper-case letters, so every reference must be double-quoted`,
        subject,
        fix: {
          label: `Rename to ${e.name.toLowerCase()}`,
          apply: (d) => {
            const en = d.enums.find((x) => x.id === e.id);
            if (en) renameEnum(d, en, en.name.toLowerCase());
          },
        },
      });
    }
    if (!usedEnums.has(e.name)) {
      add({
        rule: 'unused-enum',
        severity: 'info',
        message: `Enum ${e.name} is not used by any column`,
        subject,
        fix: { label: 'Delete enum', apply: (d) => void (d.enums = d.enums.filter((x) => x.id !== e.id)) },
      });
    }
  }

  const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
  return issues.sort((a, b) => order[a.severity] - order[b.severity]);
}

const SEV_WORD: Record<Severity, string> = { error: 'error', warning: 'warning', info: 'hint' };

/** Issues as Markdown, grouped by rule like the Health tab, to paste into a chat with a coding assistant. */
export function issuesMarkdown(title: string, issues: Issue[], importNotes: { line: number; message: string }[] = []): string {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const i of issues) counts[i.severity]++;
  const tally = (['error', 'warning', 'info'] as const)
    .filter((s) => counts[s])
    .map((s) => `${counts[s]} ${SEV_WORD[s]}${counts[s] > 1 ? 's' : ''}`)
    .join(', ');
  const out = [`# ${title} (PostgreSQL)`];
  if (issues.length || !importNotes.length) out.push('', tally || 'No issues from the health checks.');
  if (importNotes.length) {
    out.push('', '## Problems in the imported SQL');
    for (const d of importNotes) out.push(`- Line ${d.line}: ${d.message}`);
  }
  const byRule = new Map<string, Issue[]>();
  for (const i of issues) byRule.set(i.rule, [...(byRule.get(i.rule) ?? []), i]);
  for (const [rule, list] of byRule) {
    out.push('', `## ${RULE_LABELS[rule] ?? rule} (${SEV_WORD[list[0].severity]})`);
    for (const i of list) out.push(`- ${i.message}${i.fix ? ` — suggested fix: ${i.fix.label}` : ''}`);
  }
  return out.join('\n') + '\n';
}
