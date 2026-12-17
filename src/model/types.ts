// The in-memory schema model. Everything the app knows lives here; it is what
// gets serialized into the URL hash and what the SQL parser/generator map to.

export type FkAction = 'NO ACTION' | 'RESTRICT' | 'CASCADE' | 'SET NULL' | 'SET DEFAULT';

export interface Column {
  id: string;
  name: string;
  /** Type as written, normalised to lower case for builtins (e.g. `varchar(255)`, `ltree`, `text[]`). Enum names keep their case. */
  type: string;
  nullable: boolean;
  pk: boolean;
  unique: boolean;
  default?: string;
  check?: string;
  comment?: string;
  identity?: 'ALWAYS' | 'BY DEFAULT';
  /** Expression of a `GENERATED ALWAYS AS (…) STORED` column. */
  generated?: string;
}

export interface Index {
  id: string;
  name: string;
  /** Column names or raw expressions. */
  columns: string[];
  unique: boolean;
  method?: string;
  /** Column names of `INCLUDE (…)`: stored in the index for index-only scans, not searchable. */
  include?: string[];
  /** `NULLS NOT DISTINCT` on a unique index: NULLs count as equal, so only one row may have them. */
  nullsNotDistinct?: boolean;
  /** Storage parameters of `WITH (…)`, as written (e.g. `fillfactor = 70`). */
  with?: string;
  where?: string;
}

export interface TableConstraint {
  id: string;
  name?: string;
  kind: 'unique' | 'check' | 'raw';
  columns?: string[];
  /** check: the boolean expression; raw: the full constraint text (EXCLUDE…). */
  expr?: string;
  /** unique: `NULLS NOT DISTINCT`. */
  nullsNotDistinct?: boolean;
}

export type TableStatus = 'draft' | 'deprecated';

export interface Table {
  id: string;
  name: string;
  schema?: string;
  comment?: string;
  columns: Column[];
  indexes: Index[];
  constraints: TableConstraint[];
  pkName?: string;
  /** Primary key column names in key order, set only when it differs from the columns' order. */
  pkOrder?: string[];
  x: number;
  y: number;
  groupId?: string;
  color?: string;
  locked?: boolean;
  status?: TableStatus;
  /** Draw inbound relations as portal chips instead of lines (Atlas view): true always, false never, unset when busy enough and portals are on. */
  portal?: boolean;
}

export interface RelationEnd {
  table: string; // table id
  columns: string[]; // column ids
}

export interface Relation {
  id: string;
  name?: string;
  from: RelationEnd; // referencing (child, holds the FK)
  to: RelationEnd; // referenced (parent)
  onDelete: FkAction;
  onUpdate: FkAction;
}

export interface EnumType {
  id: string;
  name: string;
  schema?: string;
  values: string[];
  comment?: string;
}

export interface Extension {
  name: string;
  schema?: string;
}

export interface Group {
  id: string;
  name: string;
  color: string;
  locked?: boolean;
}

export interface Note {
  id: string;
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  attachedTo?: string; // table id
}

export type ViewMode = 'atlas' | 'blueprint' | 'constellation';

export interface Schema {
  v: 1;
  name: string;
  extensions: Extension[];
  enums: EnumType[];
  tables: Table[];
  relations: Relation[];
  groups: Group[];
  notes: Note[];
  /** Statements the parser keeps verbatim (views, functions, triggers…). */
  raw: string[];
  view?: ViewMode;
  /** Health issues the user chose to ignore. */
  ignored?: IgnoredIssue[];
}

/** A health issue the user chose to ignore, named by what it is about so it is recognised again after a SQL round trip. */
export interface IgnoredIssue {
  rule: string;
  /** See tableRef. */
  table?: string;
  columns?: string[];
  index?: string;
  enum?: string;
}

/** A table's name, schema-qualified when it has a schema. */
export const tableRef = (t: { name: string; schema?: string }) => (t.schema ? `${t.schema}.${t.name}` : t.name);

/** Primary key column names in key order: pkOrder first, then any other key column in column order. */
export function primaryKey(t: Table): string[] {
  const flagged = t.columns.filter((c) => c.pk).map((c) => c.name);
  if (!t.pkOrder?.length) return flagged;
  const head = t.pkOrder.filter((n, k) => flagged.includes(n) && t.pkOrder!.indexOf(n) === k);
  return [...head, ...flagged.filter((n) => !head.includes(n))];
}

export const emptySchema = (): Schema => ({
  v: 1,
  name: 'Untitled schema',
  extensions: [],
  enums: [],
  tables: [],
  relations: [],
  groups: [],
  notes: [],
  raw: [],
});
