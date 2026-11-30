import type { Category, D1Database } from '../shared/contracts.ts';
export async function listCategories(db: D1Database): Promise<Category[]> {
  const result = await db.prepare('SELECT id, name FROM categories ORDER BY name COLLATE NOCASE').all<Category>();
  return result.results;
}
export async function createCategory(db: D1Database, name: unknown): Promise<Category | null> {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) return null;
  const value = name.trim();
  const id = `category-${crypto.randomUUID()}`;
  await db.prepare('INSERT OR IGNORE INTO categories (id, name) VALUES (?, ?)').bind(id, value).run();
  return await db.prepare('SELECT id, name FROM categories WHERE name = ?').bind(value).first<Category>();
}
