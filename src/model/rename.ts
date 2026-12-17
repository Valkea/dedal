// Renames that keep the references to the old name in step: index and constraint
// columns, the primary key's order and the ignored health issues.

import { baseTypeName } from '../sql/pg';
import { tableRef, type Column, type EnumType, type Index, type Schema, type Table } from './types';

export function renameColumn(d: Schema, t: Table, col: Column, name: string) {
  const old = col.name;
  const swap = (n: string) => (n === old ? name : n);
  for (const ix of t.indexes) {
    ix.columns = ix.columns.map(swap);
    if (ix.include) ix.include = ix.include.map(swap);
  }
  for (const k of t.constraints) if (k.columns) k.columns = k.columns.map(swap);
  if (t.pkOrder) t.pkOrder = t.pkOrder.map(swap);
  const ref = tableRef(t);
  for (const x of d.ignored ?? []) if (x.table === ref && x.columns) x.columns = x.columns.map(swap);
  col.name = name;
}

export function renameTable(d: Schema, t: Table, name: string) {
  const old = tableRef(t);
  t.name = name;
  const ref = tableRef(t);
  for (const x of d.ignored ?? []) if (x.table === old) x.table = ref;
}

export function renameIndex(d: Schema, t: Table, ix: Index, name: string) {
  const ref = tableRef(t);
  for (const x of d.ignored ?? []) if (x.table === ref && x.index === ix.name) x.index = name;
  ix.name = name;
}

export function renameEnum(d: Schema, en: EnumType, name: string) {
  const old = en.name;
  en.name = name;
  for (const t of d.tables) for (const c of t.columns) if (baseTypeName(c.type) === old) c.type = c.type.replace(old, name);
  for (const x of d.ignored ?? []) if (x.enum === old) x.enum = name;
}
