import { afterEach, describe, expect, it } from 'vitest';
import { createCategory, listCategories } from '../../src/api/categories.ts';
import { baseEnv } from './sqlite-d1.ts';

describe('category identifiers',()=>{
  const env=baseEnv(); afterEach(()=>env.DB.close());
  it('uses collision-safe UUID ids for distinct names with the same slug and reuses exact names',async()=>{
    const research=await createCategory(env.DB,"R&D"); const spaced=await createCategory(env.DB,'R D'); const duplicate=await createCategory(env.DB,'R&D');
    expect(research?.id).toMatch(/^category-[0-9a-f-]{36}$/); expect(spaced?.id).toMatch(/^category-[0-9a-f-]{36}$/);
    expect(spaced?.id).not.toBe(research?.id); expect(duplicate?.id).toBe(research?.id);
    expect((await listCategories(env.DB)).map(c=>c.name)).toEqual(['R D','R&D']);
  });
});
