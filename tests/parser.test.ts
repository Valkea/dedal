import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseSql } from '../src/sql/parser';
import { generateSql } from '../src/sql/generator';
import { applyLayout } from '../src/sql/layoutMeta';
import { decodeSchema, encodeSchema } from '../src/share/codec';
import { primaryKey } from '../src/model/types';

// private reference schema, not in the repo: SCHEMA_DIR=/path/to/dir with schema-v15.sql
const REF = `${process.env.SCHEMA_DIR ?? '.missing'}/schema-v15.sql`;

const strip = (s: ReturnType<typeof parseSql>['schema']) => ({
  ext: s.extensions.map((e) => e.name),
  enums: s.enums.map((e) => [e.name, e.values]),
  tables: s.tables.map((t) => ({
    name: t.name,
    comment: t.comment,
    pk: primaryKey(t),
    cols: t.columns.map((c) => [c.name, c.type, c.nullable, c.pk, c.unique, c.default ?? null, c.check ?? null, c.comment ?? null]),
    idx: t.indexes.map((i) => [i.name, i.columns, i.unique, i.method ?? null, i.include ?? null, !!i.nullsNotDistinct, i.with ?? null, i.where ?? null]),
    cons: t.constraints.map((k) => [k.name ?? null, k.kind, k.columns ?? null, k.expr ?? null, !!k.nullsNotDistinct]),
  })),
  rels: s.relations.map((r) => {
    const name = (tid: string, cids: string[]) => {
      const t = s.tables.find((x) => x.id === tid)!;
      return `${t.name}(${cids.map((c) => t.columns.find((x) => x.id === c)!.name)})`;
    };
    return `${name(r.from.table, r.from.columns)}->${name(r.to.table, r.to.columns)} ${r.onDelete}/${r.onUpdate}`;
  }),
});

describe('parser', () => {
  it('parses columns, constraints and inline references', () => {
    const { schema, diagnostics } = parseSql(`
      CREATE EXTENSION IF NOT EXISTS ltree;
      CREATE TYPE mood AS ENUM ('sad', 'ok');
      CREATE TABLE a (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, path ltree NOT NULL UNIQUE, m mood DEFAULT 'ok');
      CREATE TABLE b (
        id serial,
        a_id bigint REFERENCES a ON DELETE CASCADE,
        price numeric(10, 2) CHECK (price > 0),
        tags text[],
        CONSTRAINT b_pk PRIMARY KEY (id),
        UNIQUE (a_id, price)
      );
      CREATE INDEX b_tags ON b USING gin (tags) WHERE tags IS NOT NULL;
      CREATE VIEW v AS SELECT 1;
    `);
    expect(diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const s = strip(schema);
    expect(s.ext).toEqual(['ltree']);
    expect(s.tables[0].cols[0]).toEqual(['id', 'bigint', false, true, false, null, null, null]);
    expect(s.tables[1].cols[2]).toEqual(['price', 'numeric(10, 2)', true, false, false, null, 'price > 0', null]);
    expect(s.tables[1].cols[3][1]).toEqual('text[]');
    expect(s.tables[1].cons).toEqual([[null, 'unique', ['a_id', 'price'], null, false]]);
    expect(s.tables[1].idx).toEqual([['b_tags', ['tags'], false, 'gin', null, false, null, 'tags IS NOT NULL']]);
    expect(s.rels).toEqual(['b(a_id)->a(id) CASCADE/NO ACTION']);
    expect(schema.tables[1].pkName).toBe('b_pk');
    expect(schema.raw).toEqual(['CREATE VIEW v AS SELECT 1']);
  });

  it('reports errors with positions and keeps going', () => {
    const { schema, diagnostics } = parseSql(`CREATE TABLE a (id int,, name text);\nCREATE TABLE b (id int);`);
    expect(schema.tables.map((t) => t.name)).toEqual(['a', 'b']);
    expect(diagnostics.length).toBeGreaterThan(0);
  });

  it('reads the layout comment, including the pre-rename `asterion:layout:` and `opendb:layout:` markers', () => {
    const { schema } = parseSql(readFileSync('src/sample.sql', 'utf8'));
    const sql = generateSql(schema, { embedLayout: true });
    const blob = parseSql(sql).layoutBlob;
    expect(blob).toBeTruthy();
    expect(sql).toContain('-- dedal:layout:');
    expect(parseSql(sql.replace(/dedal:layout:/g, 'asterion:layout:')).layoutBlob).toBe(blob);
    expect(parseSql(sql.replace(/dedal:layout:/g, 'opendb:layout:')).layoutBlob).toBe(blob);
  });

  it.runIf(existsSync(REF))('parses the reference schema and round-trips through SQL and the URL codec', () => {
    const src = readFileSync(REF, 'utf8');
    const first = parseSql(src);
    expect(first.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(first.schema.tables).toHaveLength(27);
    expect(first.schema.relations).toHaveLength(41);
    expect(first.schema.enums).toHaveLength(8);
    // the unquoted enum references are flagged
    expect(first.diagnostics.some((d) => /folds it to enum_weights_access/.test(d.message))).toBe(true);
    const models = first.schema.tables.find((t) => t.name === 'models')!;
    expect(models.columns.find((c) => c.name === 'weights_access')!.type).toBe('ENUM_WEIGHTS_ACCESS');

    const sql = generateSql(first.schema, { embedLayout: true });
    const second = parseSql(sql);
    expect(second.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
    expect(strip(second.schema)).toEqual(strip(first.schema));
    expect(applyLayout(second.schema, second.layoutBlob!)).toBe(true);

    const packed = encodeSchema(first.schema);
    expect(strip(decodeSchema(packed))).toEqual(strip(first.schema));
    console.log('generated SQL bytes', sql.length, 'URL payload chars', packed.length);
  });
});

// Each sample is written exactly as the generator writes SQL, so parsing and writing it back must
// give the same text: whatever the parser drops or reorders shows up as a difference. Comparing two
// parsed models instead would miss it, as both would lack the same thing.
const ROUND_TRIP: Record<string, string> = {
  'tables, keys and constraints': `CREATE TYPE mood AS ENUM ('sad', 'ok');

CREATE TABLE users (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email   text NOT NULL UNIQUE,
  feeling mood DEFAULT 'ok',
  score   numeric(5, 2) CHECK (score >= 0)
);
COMMENT ON TABLE users IS 'People who sign in';
COMMENT ON COLUMN users.email IS 'Lower-cased';

CREATE TABLE roles (
  id   int PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE user_roles (
  user_id    bigint,
  role_id    int,
  granted_at timestamptz,
  CONSTRAINT user_roles_pkey PRIMARY KEY (role_id, user_id),
  UNIQUE NULLS NOT DISTINCT (user_id, granted_at),
  CONSTRAINT one_grant UNIQUE (role_id, granted_at),
  CHECK (granted_at > '2000-01-01')
);

ALTER TABLE user_roles
  ADD FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE user_roles
  ADD FOREIGN KEY (role_id) REFERENCES roles (id);
`,
  'index options': `CREATE TABLE docs (
  id      bigint PRIMARY KEY,
  owner   bigint NOT NULL,
  title   text NOT NULL,
  body    tsvector,
  deleted timestamptz
);
CREATE UNIQUE INDEX docs_title ON docs (lower(title)) INCLUDE (id, owner) NULLS NOT DISTINCT WITH (fillfactor = 70) WHERE deleted IS NULL;
CREATE INDEX docs_owner ON docs (owner DESC NULLS LAST, title text_pattern_ops);
CREATE INDEX docs_body ON docs USING gin (body) WITH (fastupdate = off);
`,
  'schemas and quoted names': `CREATE SCHEMA IF NOT EXISTS app;

CREATE TABLE app."Accounts" (
  "Id"   int,
  region text,
  PRIMARY KEY (region, "Id")
);
CREATE INDEX "Accounts_Id" ON app."Accounts" ("Id") INCLUDE (region);
`,
};

describe('round trip', () => {
  for (const [name, sql] of Object.entries(ROUND_TRIP)) {
    it(`writes back ${name} unchanged`, () => {
      const first = parseSql(sql);
      expect(first.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
      expect(generateSql(first.schema)).toBe(sql);
      expect(strip(decodeSchema(encodeSchema(first.schema)))).toEqual(strip(first.schema));
    });
  }

  it('keeps a column UNIQUE NULLS NOT DISTINCT, as a constraint', () => {
    const t = parseSql('CREATE TABLE a (id int PRIMARY KEY, code text UNIQUE NULLS NOT DISTINCT);').schema.tables[0];
    expect(t.columns[1].unique).toBe(false);
    expect(t.constraints).toMatchObject([{ kind: 'unique', columns: ['code'], nullsNotDistinct: true }]);
    expect(generateSql(parseSql('CREATE TABLE a (id int PRIMARY KEY, code text UNIQUE NULLS NOT DISTINCT);').schema)).toContain('UNIQUE NULLS NOT DISTINCT (code)');
  });

  it('pairs a REFERENCES without columns with the key columns in key order', () => {
    const { schema } = parseSql(`
      CREATE TABLE ur (user_id int, role_id int, PRIMARY KEY (role_id, user_id));
      CREATE TABLE log (r int, u int, FOREIGN KEY (r, u) REFERENCES ur);
    `);
    const ur = schema.tables[0];
    expect(schema.relations[0].to.columns.map((id) => ur.columns.find((c) => c.id === id)!.name)).toEqual(['role_id', 'user_id']);
  });

  it('opens a share link saved before key order was kept, with the key in column order', () => {
    const old = parseSql('CREATE TABLE ur (user_id int, role_id int, PRIMARY KEY (role_id, user_id));').schema;
    delete old.tables[0].pkOrder;
    expect(primaryKey(decodeSchema(encodeSchema(old)).tables[0])).toEqual(['user_id', 'role_id']);
  });
});
