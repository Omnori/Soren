const { normalizeNotionId, withRetry } = require('./notion');

const SCOPE_CACHE_TTL_MS = 5 * 60 * 1000;
const scopeCache = new Map();

function cacheKey(rootIds, objectId) {
    return `${rootIds.slice().sort().join(',')}::${objectId}`;
}

function readCache(key) {
    const entry = scopeCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > SCOPE_CACHE_TTL_MS) {
        scopeCache.delete(key);
        return null;
    }
    return entry.value;
}

function writeCache(key, value) {
    scopeCache.set(key, { value, createdAt: Date.now() });
    if (scopeCache.size > 2000) {
        const oldest = scopeCache.keys().next().value;
        scopeCache.delete(oldest);
    }
}

function parentIdFrom(object) {
    const parent = object?.parent;
    if (!parent || parent.type === 'workspace') return null;
    return parent[parent.type] || parent.page_id || parent.database_id || parent.block_id || parent.data_source_id || null;
}

async function retrieveParent(client, objectId) {
    const attempts = [
        () => client.pages?.retrieve?.({ page_id: objectId }),
        () => client.databases?.retrieve?.({ database_id: objectId }),
        () => client.blocks?.retrieve?.({ block_id: objectId }),
        () => client.dataSources?.retrieve?.({ data_source_id: objectId }),
    ];

    for (const attempt of attempts) {
        if (typeof attempt !== 'function') continue;
        try {
            const object = await withRetry(attempt);
            if (object) return parentIdFrom(object);
        } catch {
            // Try the next object type.
        }
    }
    return undefined;
}

/**
 * Returns true when objectId is one of the allowed roots or descends from one.
 * Unknown/unresolvable objects fail closed.
 */
async function isNotionObjectInScope(client, rawObjectId, rawRootIds, options = {}) {
    const objectId = normalizeNotionId(rawObjectId);
    const rootIds = (Array.isArray(rawRootIds) ? rawRootIds : [rawRootIds])
        .map(normalizeNotionId)
        .filter(Boolean);
    if (!objectId || rootIds.length === 0) return false;
    if (rootIds.includes(objectId)) return true;

    const key = cacheKey(rootIds, objectId);
    const cached = readCache(key);
    if (cached !== null) return cached;

    const maxDepth = options.maxDepth || 12;
    const visited = new Set([objectId]);
    let currentId = objectId;

    for (let depth = 0; depth < maxDepth; depth++) {
        const parentId = await retrieveParent(client, currentId);
        if (parentId === undefined) {
            writeCache(key, false);
            return false;
        }
        if (!parentId) {
            writeCache(key, false);
            return false;
        }

        const normalizedParent = normalizeNotionId(parentId);
        if (rootIds.includes(normalizedParent)) {
            writeCache(key, true);
            return true;
        }
        if (!normalizedParent || visited.has(normalizedParent)) {
            writeCache(key, false);
            return false;
        }
        visited.add(normalizedParent);
        currentId = normalizedParent;
    }

    writeCache(key, false);
    return false;
}

function clearNotionScopeCache() {
    scopeCache.clear();
}

module.exports = {
    isNotionObjectInScope,
    clearNotionScopeCache,
};
