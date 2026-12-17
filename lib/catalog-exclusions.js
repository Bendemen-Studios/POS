import db from './db';

const parseArray = value => { try { const parsed = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed : []; } catch (_) { return []; } };
const parseObject = value => { try { const parsed = JSON.parse(value || '{}'); return parsed && typeof parsed === 'object' ? parsed : {}; } catch (_) { return {}; } };

// DDL may acquire an exclusive metadata lock. Run migrations once per
// process, not on every product or stock request.
let schemaReady;
function ensureCatalogExclusionsSchema() {
  if (!schemaReady) schemaReady = (async () => {
    await db.query(`CREATE TABLE IF NOT EXISTS pos_catalog_exclusions (
      id TINYINT NOT NULL PRIMARY KEY, excluded_products LONGTEXT NOT NULL,
      excluded_categories LONGTEXT NOT NULL, category_rules LONGTEXT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);
    // Upgrade older installations before selecting the newer rule column.
    try { await db.query('ALTER TABLE pos_catalog_exclusions ADD COLUMN category_rules LONGTEXT NULL'); } catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error; }
    await db.query(`CREATE TABLE IF NOT EXISTS pos_store_catalog_exclusions (
      store_id VARCHAR(191) NOT NULL PRIMARY KEY,
      excluded_products LONGTEXT NOT NULL,
      category_rules LONGTEXT NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);
  })().catch(error => { schemaReady = null; throw error; });
  return schemaReady;
}

export async function getStoreCatalogExclusions(storeId) {
  await ensureCatalogExclusionsSchema();
  if (storeId) {
    const [rows] = await db.query('SELECT excluded_products, category_rules FROM pos_store_catalog_exclusions WHERE store_id = ? LIMIT 1', [String(storeId)]);
    if (rows[0]) return { excludedProducts: parseArray(rows[0].excluded_products).map(Number), categoryRules: parseObject(rows[0].category_rules), storeId: String(storeId), source: 'store' };
  }

  // Backward compatibility: older POS versions stored exclusions globally.
  // Use that legacy configuration only as a starting point for branches that
  // do not yet have their own row; saving a branch creates its independent row.
  const [legacyRows] = await db.query('SELECT excluded_products, excluded_categories, category_rules FROM pos_catalog_exclusions WHERE id = 1 LIMIT 1');
  if (legacyRows[0]) {
    const categoryRules = parseObject(legacyRows[0].category_rules);
    for (const categoryId of parseArray(legacyRows[0].excluded_categories)) {
      const id = String(categoryId);
      if (!categoryRules[id]) categoryRules[id] = { excluded: true, priority: 0 };
    }
    return {
      excludedProducts: parseArray(legacyRows[0].excluded_products).map(Number),
      categoryRules,
      storeId: storeId ? String(storeId) : null,
      source: 'legacy-global'
    };
  }

  return { excludedProducts: [], categoryRules: {}, storeId: storeId ? String(storeId) : null, source: 'store-empty' };
}

export function createCatalogVisibilityFilter(exclusions, catalogCategories = []) {
  const excludedProducts = new Set(exclusions.excludedProducts || []);
  const categoryRules = exclusions.categoryRules || {};
  const parentById = new Map(
    (Array.isArray(catalogCategories) ? catalogCategories : [])
      .map(category => [String(category.id), String(category.parent || '0')])
  );
  return product => isCatalogProductVisible(product, exclusions, catalogCategories, {excludedProducts,categoryRules,parentById});
}

export function isCatalogProductVisible(product, exclusions, catalogCategories = [], prepared) {
  if (prepared ? prepared.excludedProducts.has(Number(product.id)) : (exclusions.excludedProducts || []).includes(Number(product.id))) return false;

  const assignedCategoryIds = new Set(
    (Array.isArray(product.categories) ? product.categories : [])
      .map(category => category?.id ?? category)
      .filter(id => id !== null && id !== undefined && String(id) !== '')
      .map(String)
  );
  if (!assignedCategoryIds.size && product.primary_category_id) {
    assignedCategoryIds.add(String(product.primary_category_id));
  }

  const categoryRules = prepared?.categoryRules || exclusions.categoryRules || {};
  const parentById = prepared?.parentById || new Map(
    (Array.isArray(catalogCategories) ? catalogCategories : [])
      .map(category => [String(category.id), String(category.parent || '0')])
  );

  // Excluding a subcategory is independent: products directly assigned to
  // that subcategory are hidden, regardless of their other category assignments.
  // Excluding a parent also cascades to all descendants.
  for (const assignedId of assignedCategoryIds) {
    if (categoryRules[assignedId]?.excluded === true &&
        (parentById.get(assignedId) || '0') !== '0') return false;

    let ancestorId = parentById.get(assignedId) || '0';
    const visited = new Set([assignedId]);
    while (ancestorId && ancestorId !== '0' && !visited.has(ancestorId)) {
      if (categoryRules[ancestorId]?.excluded === true) return false;
      visited.add(ancestorId);
      ancestorId = parentById.get(ancestorId) || '0';
    }
  }

  // For multiple direct category assignments, the highest priority wins.
  // This lets a real product category outrank a low-priority auxiliary tag.
  let winningRule = null;
  for (const categoryId of assignedCategoryIds) {
    const rule = categoryRules[categoryId];
    if (!rule || typeof rule !== 'object' ||
        (rule.excluded !== true && rule.excluded !== false)) continue;
    const priorityValue = Number(rule.priority);
    const candidate = {
      excluded: rule.excluded === true,
      priority: Number.isFinite(priorityValue) ? priorityValue : 0
    };
    if (
      !winningRule ||
      candidate.priority > winningRule.priority ||
      (candidate.priority === winningRule.priority && candidate.excluded && !winningRule.excluded)
    ) winningRule = candidate;
  }

  return winningRule ? !winningRule.excluded : true;
}
