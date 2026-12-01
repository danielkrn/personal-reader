import type { Category, D1Database } from '../shared/contracts.ts';
export async function listCategories(db: D1Database): Promise<Category[]> {
  const result = await db.prepare('SELECT id, name FROM categories ORDER BY name COLLATE NOCASE').all<Category>();
  return result.results;
}
function categoryName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const value = name.trim();
  return value && value.length <= 80 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) ? value : null;
}

export async function getCategory(db: D1Database, id: string): Promise<Category | null> {
  return db.prepare('SELECT id, name FROM categories WHERE id = ?').bind(id).first<Category>();
}

export async function patchCategory(db: D1Database, id: string, payload: unknown): Promise<Category | null | 'invalid' | 'conflict'> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== 1 || !Object.hasOwn(payload, 'name')) return 'invalid';
  const value = categoryName((payload as { name?: unknown }).name);
  if (!value) return 'invalid';
  const updated = await db.prepare(`UPDATE categories SET name = ? WHERE id = ? AND NOT EXISTS (
    SELECT 1 FROM categories other WHERE other.name = ? AND other.id <> ?
  ) RETURNING id, name`).bind(value, id, value, id).first<Category>();
  return updated ?? (await getCategory(db, id) ? 'conflict' : null);
}

export async function deleteCategory(db: D1Database, id: string): Promise<boolean> {
  // The existing ON DELETE SET NULL relation preserves assigned articles.
  return !!await db.prepare('DELETE FROM categories WHERE id = ? RETURNING id').bind(id).first<{ id: string }>();
}

export async function createCategory(db: D1Database, name: unknown): Promise<Category | null> {
  const value = categoryName(name);
  if (!value) return null;
  const id = `category-${crypto.randomUUID()}`;
  await db.prepare('INSERT OR IGNORE INTO categories (id, name) VALUES (?, ?)').bind(id, value).run();
  return await db.prepare('SELECT id, name FROM categories WHERE name = ?').bind(value).first<Category>();
}
