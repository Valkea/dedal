import { existsSync, readFileSync } from 'node:fs';
import { produce } from 'immer';
import { describe, expect, it } from 'vitest';
import { diffGhosts, diffMarks, diffSchemas, mergedColumns, migrationSql } from '../src/analysis/diff';
import { joinSql, shortestPath } from '../src/analysis/graph';
import { ignoreIssue, issuesMarkdown, lintSchema, splitIgnored, unignoreIssue } from '../src/analysis/lint';
import { renameColumn, renameIndex, renameTable } from '../src/model/rename';
import { decodeSchema, encodeSchema } from '../src/share/codec';
import { generateSql } from '../src/sql/generator';
import { applyLayout } from '../src/sql/layoutMeta';
import { parseSql } from '../src/sql/parser';

// private reference schemas, not in the repo: SCHEMA_DIR=/path/to/dir with schema-v14.sql and schema-v15.sql
const DOCS = process.env.SCHEMA_DIR ?? '.missing';
const has = existsSync(`${DOCS}/schema-v15.sql`) && existsSync(`${DOCS}/schema-v14.sql`);
const load = (v: number) => parseSql(readFileSync(`${DOCS}/schema-v${v}.sql`, 'utf8')).schema;
const byRule = (s: ReturnType<typeof load>) => {
  const m: Record<string, number> = {};
  for (const i of lintSchema(s)) m[i.rule] = (m[i.rule] ?? 0) + 1;
  return m;
};

describe('lint', () => {
  it('flags type problems on a small schema', () => {
    const { schema } = parseSql(`
      CREATE TABLE a (id bigint PRIMARY KEY, path ltree);
      CREATE TABLE b (id serial PRIMARY KEY, a_id integer REFERENCES a, note text);
      CREATE TABLE c (x int);
    `);
    const rules = byRule(schema);
    expect(rules['missing-extension']).toBe(1);
    expect(rules['fk-type-mismatch']).toBe(1);
    expect(rules['fk-missing-index']).toBe(1);
    expect(rules['no-primary-key']).toBe(1);
    expect(rules['orphan-table']).toBe(1);
    const fixed = produce(schema, (d) => lintSchema(schema).forEach((i) => i.fix?.apply(d)));
    expect(fixed.extensions.map((e) => e.name)).toEqual(['ltree']);
    expect(fixed.tables[1].indexes.map((i) => i.columns)).toEqual([['a_id']]);
  });

  it('writes the issues as Markdown grouped by rule', () => {
    const { schema } = parseSql(`
      CREATE TABLE a (id bigint PRIMARY KEY);
      CREATE TABLE b (id serial PRIMARY KEY, a_id integer REFERENCES a);
    `);
    const md = issuesMarkdown('Schema health issues', lintSchema(schema), [{ line: 3, message: 'Skipped statement' }]);
    expect(md).toMatch(/^# Schema health issues \(PostgreSQL\)\n\n2 warnings\n/);
    expect(md).toContain('## Problems in the imported SQL\n- Line 3: Skipped statement\n');
    expect(md).toContain('## FK type mismatches (warning)\n- b.a_id is integer but a.id is bigint');
    expect(md).toContain('— suggested fix: Create index');
  });

  it.runIf(has)('finds the known issues in the reference schema and the quick fixes clear them', () => {
    const s = load(15);
    const rules = byRule(s);
    expect(rules['fk-missing-index']).toBe(22);
    expect(rules['redundant-index']).toBe(8);
    expect(rules['double-escaped-comment']).toBe(10);
    expect(rules['fk-type-mismatch']).toBeUndefined();
    const fixed = produce(s, (d) => lintSchema(s).filter((i) => i.rule !== 'mixed-case').forEach((i) => i.fix?.apply(d)));
    const after = byRule(fixed);
    expect(after['fk-missing-index']).toBeUndefined();
    expect(after['redundant-index']).toBeUndefined();
    expect(after['double-escaped-comment']).toBeUndefined();
  });
});

describe('index checks', () => {
  const lint = (sql: string) => lintSchema(parseSql(sql).schema);
  const messages = (sql: string, rule: string) => lint(sql).filter((i) => i.rule === rule).map((i) => i.message);
  const PARENT = 'CREATE TABLE p (id int PRIMARY KEY, a int, b int, UNIQUE (a, b));';

  it('reads an index as covered only by one that starts with the same columns in the same order', () => {
    expect(messages('CREATE TABLE t (id int PRIMARY KEY, a int, b int, c int); CREATE INDEX t_ab ON t (a, b); CREATE INDEX t_bac ON t (b, a, c);', 'redundant-index')).toEqual([]);
    expect(messages('CREATE TABLE t (id int PRIMARY KEY, a int, b int); CREATE INDEX t_a ON t (a); CREATE INDEX t_ab ON t (a, b);', 'redundant-index')).toEqual([
      't_a on t(a) is already covered by t_ab',
    ]);
  });

  it('flags the second of two identical indexes only, so Fix all keeps one', () => {
    const { schema } = parseSql('CREATE TABLE t (id int PRIMARY KEY, a int); CREATE INDEX i1 ON t (a); CREATE INDEX i2 ON t (a);');
    const issues = lintSchema(schema).filter((i) => i.rule === 'redundant-index');
    expect(issues.map((i) => i.message)).toEqual(['i2 on t(a) duplicates i1']);
    const fixed = produce(schema, (d) => issues.forEach((i) => i.fix!.apply(d)));
    expect(fixed.tables[0].indexes.map((i) => i.name)).toEqual(['i1']);
  });

  it('keeps an index with INCLUDE unless another one also holds those columns', () => {
    const base = 'CREATE TABLE t (id int PRIMARY KEY, a int, b int, x int);';
    expect(messages(`${base} CREATE INDEX t_a ON t (a) INCLUDE (x); CREATE INDEX t_ab ON t (a, b);`, 'redundant-index')).toEqual([]);
    expect(messages(`${base} CREATE INDEX t_a ON t (a) INCLUDE (x); CREATE INDEX t_ax ON t (a, x);`, 'redundant-index')).toEqual(['t_a on t(a) is already covered by t_ax']);
    // the plain one is the redundant one, whichever comes first
    expect(messages(`${base} CREATE INDEX t_a ON t (a); CREATE INDEX t_ai ON t (a) INCLUDE (x);`, 'redundant-index')).toEqual(['t_a on t(a) is already covered by t_ai']);
    expect(messages(`${base} CREATE INDEX t_ai ON t (a) INCLUDE (x); CREATE INDEX t_a ON t (a);`, 'redundant-index')).toEqual(['t_a on t(a) is already covered by t_ai']);
  });

  it('compares sort order and operator class as written when looking for redundant indexes', () => {
    // a text_pattern_ops index serves LIKE 'x%', which the plain (a, b) can't
    expect(messages('CREATE TABLE t (id int PRIMARY KEY, a text, b int); CREATE INDEX t_a ON t (a text_pattern_ops); CREATE INDEX t_ab ON t (a, b);', 'redundant-index')).toEqual([]);
  });

  it('takes the primary key in key order, not column order', () => {
    const sql = `CREATE TABLE u (id int PRIMARY KEY); CREATE TABLE r (id int PRIMARY KEY);
      CREATE TABLE ur (user_id int REFERENCES u, role_id int REFERENCES r, PRIMARY KEY (role_id, user_id));`;
    expect(messages(sql, 'fk-missing-index')).toEqual(['ur(user_id) → u: no index starts with user_id — joins and ON DELETE checks scan the table']);
    expect(messages(`${sql} CREATE INDEX ur_role ON ur (role_id); CREATE INDEX ur_user ON ur (user_id);`, 'redundant-index')).toEqual([
      'ur_role on ur(role_id) is already covered by PRIMARY KEY',
    ]);
  });

  it('counts an index for a foreign key whatever its sort order or operator class, and its columns in any order', () => {
    const fk = (index: string) => messages(`${PARENT} CREATE TABLE t (id int PRIMARY KEY, a int, b int, FOREIGN KEY (a, b) REFERENCES p (a, b)); ${index}`, 'fk-missing-index');
    expect(fk('CREATE INDEX t_ba ON t (b, a);')).toEqual([]);
    expect(fk('CREATE INDEX t_ab ON t (a DESC NULLS LAST, b int4_ops);')).toEqual([]);
    expect(fk('CREATE INDEX t_ab ON t ("a" DESC, b);')).toEqual([]);
    expect(fk('CREATE INDEX t_ab ON t (a COLLATE "C", b);')).toHaveLength(1);
    expect(fk('CREATE INDEX t_ab ON t ((a + 0), b);')).toHaveLength(1);
    expect(fk('CREATE INDEX t_a ON t (a);')).toHaveLength(1);
  });

  it('counts a partial index for a foreign key when its WHERE only excludes NULL keys', () => {
    const fk = (index: string) =>
      messages(`CREATE TABLE p (id int PRIMARY KEY); CREATE TABLE t (id int PRIMARY KEY, p_id int REFERENCES p, gone boolean); ${index}`, 'fk-missing-index');
    expect(fk('CREATE INDEX t_p ON t (p_id) WHERE p_id IS NOT NULL;')).toEqual([]);
    expect(fk('CREATE INDEX t_p ON t (p_id) WHERE ("p_id" is not null);')).toEqual([]);
    expect(fk('CREATE INDEX t_p ON t (p_id) WHERE NOT gone;')).toHaveLength(1);
    expect(fk('CREATE INDEX t_p ON t (p_id) WHERE p_id IS NOT NULL OR gone;')).toHaveLength(1);
    expect(fk('CREATE INDEX t_p ON t (p_id) WHERE p_id IS NOT NULL AND gone;')).toHaveLength(1);
    expect(fk('CREATE INDEX t_p ON t USING hash (p_id);')).toEqual([]);
    expect(fk('CREATE INDEX t_p ON t USING gin (p_id);')).toHaveLength(1);
  });

  it('flags an INCLUDE column the table lacks', () => {
    expect(messages('CREATE TABLE t (id int PRIMARY KEY, a int); CREATE INDEX t_a ON t (a) INCLUDE (nope);', 'unknown-index-column')).toEqual([
      'Index t_a references unknown column nope',
    ]);
  });
});

describe('ignored issues', () => {
  const SQL = `CREATE TABLE p (id int PRIMARY KEY);
    CREATE TABLE t (id int PRIMARY KEY, p_id int REFERENCES p, "Name" text);
    CREATE INDEX t_id ON t (id);`;
  const fkIssue = (s: ReturnType<typeof parseSql>['schema']) => lintSchema(s).find((i) => i.rule === 'fk-missing-index')!;

  it('hides an ignored issue and finds it again after a SQL round trip and in a share link', () => {
    const { schema } = parseSql(SQL);
    const ignored = produce(schema, (d) => ignoreIssue(d, fkIssue(schema).subject));
    const split = splitIgnored(lintSchema(ignored), ignored.ignored);
    expect(split.ignored.map((i) => i.rule)).toEqual(['fk-missing-index']);
    expect(split.active.some((i) => i.rule === 'fk-missing-index')).toBe(false);
    expect(split.stale).toEqual([]);

    const back = parseSql(generateSql(ignored, { embedLayout: true }));
    applyLayout(back.schema, back.layoutBlob!);
    expect(splitIgnored(lintSchema(back.schema), back.schema.ignored).ignored.map((i) => i.rule)).toEqual(['fk-missing-index']);
    expect(decodeSchema(encodeSchema(ignored)).ignored).toEqual(ignored.ignored);

    const restored = produce(ignored, (d) => unignoreIssue(d, fkIssue(schema).subject));
    expect(restored.ignored).toBeUndefined();
  });

  it('never ignores an error', () => {
    const { schema } = parseSql('CREATE TABLE p (id int, code int); CREATE TABLE t (id int PRIMARY KEY, c int REFERENCES p (code));');
    const err = lintSchema(schema).find((i) => i.rule === 'fk-target-not-unique')!;
    const s = produce(schema, (d) => ignoreIssue(d, err.subject));
    expect(splitIgnored(lintSchema(s), s.ignored).active).toContainEqual(expect.objectContaining({ rule: 'fk-target-not-unique' }));
  });

  it('carries the entries along when a table, column or index is renamed in Dedal', () => {
    const { schema } = parseSql(SQL);
    const subjects = lintSchema(schema).filter((i) => ['fk-missing-index', 'mixed-case', 'redundant-index'].includes(i.rule)).map((i) => i.subject);
    expect(subjects).toHaveLength(3);
    const s = produce(schema, (d) => {
      subjects.forEach((x) => ignoreIssue(d, x));
      const t = d.tables[1];
      renameTable(d, t, 'things');
      renameColumn(d, t, t.columns[1], 'parent_id');
      renameIndex(d, t, t.indexes[0], 'things_id');
    });
    const split = splitIgnored(lintSchema(s), s.ignored);
    expect(split.ignored.map((i) => i.rule).sort()).toEqual(['fk-missing-index', 'mixed-case', 'redundant-index']);
    expect(split.stale).toEqual([]);
  });

  it('lists an entry whose issue is gone as stale instead of dropping it', () => {
    const { schema } = parseSql(SQL);
    const s = produce(schema, (d) => ignoreIssue(d, fkIssue(schema).subject));
    const indexed = produce(s, (d) => void d.tables[1].indexes.push({ id: 'x', name: 't_p', columns: ['p_id'], unique: false }));
    expect(splitIgnored(lintSchema(indexed), indexed.ignored).stale).toEqual([{ rule: 'fk-missing-index', table: 't', columns: ['p_id'] }]);
  });

  it('applies the mixed-case fix to the key order too', () => {
    const { schema } = parseSql('CREATE TABLE t ("B" int, a int, PRIMARY KEY (a, "B"), c int);');
    const mixed = lintSchema(schema).find((i) => i.rule === 'mixed-case')!;
    const fixed = produce(schema, (d) => mixed.fix!.apply(d));
    expect(generateSql(fixed)).toContain('PRIMARY KEY (a, b)');
  });
});

describe('diff marks', () => {
  const older = parseSql(`
    CREATE TABLE a (id int PRIMARY KEY, gone text, kept text);
    CREATE TABLE old_only (id int PRIMARY KEY, a_id int REFERENCES a);
  `).schema;
  const newer = parseSql(`
    CREATE TABLE a (id int PRIMARY KEY, kept varchar(9), fresh text, more text);
    CREATE TABLE new_only (id int PRIMARY KEY, a_id int REFERENCES a);
  `).schema;
  const d = diffSchemas(older, newer);
  const names = (s: typeof older, ids: Map<string, string>) => {
    const out: string[] = [];
    for (const [id, kind] of ids) {
      const t = s.tables.find((x) => x.id === id);
      const c = s.tables.flatMap((x) => x.columns.map((col) => [x, col] as const)).find(([, col]) => col.id === id);
      out.push(`${kind}:${t ? t.name : `${c![0].name}.${c![1].name}`}`);
    }
    return out.sort();
  };

  it('marks the newer side with what was added and changed', () => {
    const m = diffMarks(d, 'current');
    expect(names(newer, m.tables)).toEqual(['added:new_only', 'changed:a']);
    expect(names(newer, m.columns)).toEqual(['added:a.fresh', 'added:a.more', 'changed:a.kept']);
    expect([...m.relations.values()]).toEqual(['added']);
    expect(newer.relations.some((r) => m.relations.has(r.id))).toBe(true);
    const absent = m.absentCols.get(newer.tables[0].id)!;
    expect([absent.kind, absent.columns.map((c) => c.name)]).toEqual(['removed', ['gone']]);
    const kept = newer.tables[0].columns.find((c) => c.name === 'kept')!;
    expect(m.colChanges.get(kept.id)).toEqual([{ field: 'type', before: 'text', after: 'varchar(9)' }]);
  });

  it('marks the older side with what was removed and changed, when the drawing is the older one', () => {
    const m = diffMarks(d, 'base');
    expect(names(older, m.tables)).toEqual(['changed:a', 'removed:old_only']);
    expect(names(older, m.columns)).toEqual(['changed:a.kept', 'removed:a.gone']);
    expect([...m.relations.values()]).toEqual(['removed']);
    expect(older.relations.some((r) => m.relations.has(r.id))).toBe(true);
    const absent = m.absentCols.get(older.tables[0].id)!;
    expect([absent.kind, absent.columns.map((c) => c.name)]).toEqual(['added', ['fresh', 'more']]);
  });

  it('lists both versions of a table as one, dropped columns back where they stood', () => {
    const t = d.tables.find((x) => x.name === 'a')!;
    const rows = mergedColumns(t.base, t.current);
    expect(rows.map((r) => `${r.kind}:${r.name}`)).toEqual(['same:id', 'removed:gone', 'changed:kept', 'added:fresh', 'added:more']);
    expect(rows[2].changes).toEqual([{ field: 'type', before: 'text', after: 'varchar(9)' }]);
    // one side only: every column is new (or gone)
    expect(mergedColumns(undefined, t.current).every((r) => r.kind === 'added')).toBe(true);
    expect(mergedColumns(t.base, undefined).every((r) => r.kind === 'removed')).toBe(true);
  });

  it('gives the tables only the compared version has, with their foreign keys tied to the drawn tables', () => {
    // drawing = older, compared = newer: new_only is missing from the drawing
    const g = diffGhosts(d, older, newer, 'current');
    expect(g.kind).toBe('added');
    expect(g.tables.map((t) => t.name)).toEqual(['new_only']);
    expect(g.relations.map((r) => `${r.from.ghost ? 'ghost ' : ''}${r.from.table.name}.${r.from.column?.name} → ${r.to.ghost ? 'ghost ' : ''}${r.to.table.name}.${r.to.column?.name}`)).toEqual([
      'ghost new_only.a_id → a.id',
    ]);
    expect(g.relations[0].to.table).toBe(older.tables[0]);
    // drawing = newer, compared = older: old_only is missing from it
    const r = diffGhosts(d, newer, older, 'base');
    expect(r.kind).toBe('removed');
    expect(r.tables.map((t) => t.name)).toEqual(['old_only']);
    expect(r.relations[0].to.table).toBe(newer.tables[0]);
  });
});

describe('diff of keys and index options', () => {
  it('sees a primary key put in another order, and an index that gained INCLUDE', () => {
    const older = parseSql('CREATE TABLE t (a int, b int, x int, PRIMARY KEY (a, b)); CREATE INDEX t_x ON t (x);').schema;
    const newer = parseSql('CREATE TABLE t (a int, b int, x int, PRIMARY KEY (b, a)); CREATE INDEX t_x ON t (x) INCLUDE (a);').schema;
    const d = diffSchemas(older, newer);
    expect(d.tables[0]).toMatchObject({ kind: 'changed', pkOrderChanged: true, columns: [] });
    expect(d.tables[0].indexesAdded.map((i) => i.include)).toEqual([['a']]);
    const sql = migrationSql(older, newer, d);
    expect(sql).toContain('-- Primary key of t is now (b, a), was (a, b)');
    expect(sql).toContain('CREATE INDEX t_x ON t (x) INCLUDE (a);');
  });
});

describe.runIf(has)('diff + migration v14 → v15', () => {
  it('reports exactly what changed', () => {
    const v14 = load(14);
    const v15 = load(15);
    const d = diffSchemas(v14, v15);
    expect(d.tables.map((t) => `${t.kind}:${t.name}`)).toEqual(['added:model_licenses', 'changed:models']);
    expect(d.tables[1].columns.map((c) => `${c.kind}:${c.name}`)).toEqual(['added:weights_access', 'added:license_id']);
    expect(d.enums.map((e) => `${e.kind}:${e.name}`)).toEqual(['added:ENUM_WEIGHTS_ACCESS']);
    expect(d.relationsAdded.map((r) => r.sig)).toEqual(['models(license_id) → model_licenses(id)']);
    const sql = migrationSql(v14, v15, d);
    expect(sql).toContain('CREATE TYPE "ENUM_WEIGHTS_ACCESS"');
    expect(sql).toContain('CREATE TABLE model_licenses');
    expect(sql).toContain('ALTER TABLE models ADD COLUMN weights_access "ENUM_WEIGHTS_ACCESS";');
    expect(sql).toContain('ALTER TABLE models ADD FOREIGN KEY (license_id) REFERENCES model_licenses (id);');
    // applying the migration on top of v14 must give v15 back
    const migrated = parseSql(`${readFileSync(`${DOCS}/schema-v14.sql`, 'utf8')}\n${sql}`);
    expect(migrated.diagnostics.filter((x) => x.severity === 'error')).toEqual([]);
    expect(diffSchemas(migrated.schema, v15).count).toBe(0);
  });

  it('is empty when nothing changed', () => {
    const v15 = load(15);
    expect(diffSchemas(v15, load(15)).count).toBe(0);
  });
});

describe.runIf(has)('graph', () => {
  it('builds the join between distant tables', () => {
    const s = load(15);
    const id = (n: string) => s.tables.find((t) => t.name === n)!.id;
    const path = shortestPath(s, id('output_judgements'), id('categories'))!;
    expect(path).toHaveLength(4);
    expect(joinSql(s, id('output_judgements'), path)).toContain('JOIN categories c ON c.id = s.category_id');
  });

  it('keeps layout through a SQL download / re-open', () => {
    const s = load(15);
    s.tables[0].x = 1234;
    s.tables[0].locked = true;
    s.groups = [{ id: 'g1', name: 'Core', color: '#7c9cff' }];
    s.tables[1].groupId = 'g1';
    s.notes = [{ id: 'n1', text: 'hello', x: 1, y: 2, w: 200, h: 100, color: '#fde68a', attachedTo: s.tables[1].id }];
    const back = parseSql(generateSql(s, { embedLayout: true }));
    expect(applyLayout(back.schema, back.layoutBlob!)).toBe(true);
    expect(back.schema.tables[0]).toMatchObject({ x: 1234, locked: true });
    expect(back.schema.tables[1].groupId).toBe('g1');
    expect(back.schema.notes[0].attachedTo).toBe(back.schema.tables[1].id);
  });
});
