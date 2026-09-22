/**
 * Saneamiento de la query pública de /api/posts.
 *
 * Esta ruta se expone al navegador y se firma con API_TOKEN en el servidor, así
 * que cualquier parámetro que se reenvíe tal cual llega a Strapi con permisos de
 * lectura totales. Antes de este módulo se reenviaba la query string entera, lo
 * que permitía a cualquiera pedir `publicationState=preview` y leer los
 * borradores sin publicar.
 *
 * Aquí la query del cliente no se reenvía: se parsea, se descarta todo lo que no
 * esté explícitamente permitido, y se reconstruye. Lo que no está en estas
 * listas no llega a Strapi.
 */

import qs from 'qs';

/** Relaciones que el cliente puede pedir poblar. */
const ALLOWED_POPULATE = new Set([
    'feature_media',
    'post_type',
    'authors',
    'authors.avatar',
    'categories',
    'tags',
    'language',
]);

/** Campos por los que se puede ordenar. */
const ALLOWED_SORT_FIELDS = new Set([
    'created_date',
    'publish_date',
    'title',
    'createdAt',
    'updatedAt',
]);

/**
 * Rutas de campo por las que se puede filtrar, como máximo `relacion.campo`.
 * Acotar esto es lo que cierra el filtrado relacional arbitrario (la clase de
 * problema de GHSA-rjg2-95x7-8qmx en Strapi 4).
 */
const ALLOWED_FILTER_PATHS = new Set([
    'title',
    'description',
    'content',
    'slug',
    'publish_date',
    'created_date',
    'categories.slug',
    'categories.title',
    'tags.slug',
    'tags.title',
    'language.code',
    'post_type.id',
    'post_type.name',
]);

const ALLOWED_OPERATORS = new Set([
    '$eq', '$eqi', '$ne', '$nei',
    '$contains', '$containsi', '$notContains', '$notContainsi',
    '$startsWith', '$endsWith',
    '$in', '$notIn',
    '$null', '$notNull',
    '$gt', '$gte', '$lt', '$lte',
]);

const GROUP_OPERATORS = new Set(['$or', '$and', '$not']);

const DEFAULT_POPULATE = ['feature_media', 'post_type', 'authors', 'tags', 'categories'];
const DEFAULT_SORT = ['created_date:desc'];
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 50;
const MAX_START = 5000;
const MAX_IN_VALUES = 50;

type Json = any;

function isScalar(value: unknown): value is string | number | boolean {
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function toInt(value: unknown): number | undefined {
    const n = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
    return Number.isFinite(n) ? n : undefined;
}

function clamp(n: number, min: number, max: number): number {
    return Math.min(Math.max(n, min), max);
}

/** qs devuelve arrays u objetos indexados según la forma de la query. */
function toList(value: Json): unknown[] {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') return [value];
    if (value && typeof value === 'object') return Object.values(value);
    return [];
}

/** El operando de un operador: escalar, o lista de escalares para $in/$notIn. */
function sanitizeOperand(value: Json): Json | undefined {
    if (Array.isArray(value)) {
        const items = value.filter(isScalar).slice(0, MAX_IN_VALUES);
        return items.length ? items : undefined;
    }
    return isScalar(value) ? value : undefined;
}

/**
 * Recorre el árbol de filtros acumulando la ruta de campo. Un operador solo se
 * conserva si la ruta acumulada está en ALLOWED_FILTER_PATHS; cualquier otra
 * rama se descarta en silencio.
 */
function sanitizeFilters(node: Json, path: string[] = []): Json | undefined {
    if (node === null || node === undefined) return undefined;

    if (Array.isArray(node)) {
        const items = node
            .map((child) => sanitizeFilters(child, path))
            .filter((child) => child !== undefined);
        return items.length ? items : undefined;
    }

    if (typeof node !== 'object') return undefined;

    const out: Record<string, Json> = {};

    for (const [key, value] of Object.entries(node)) {
        if (GROUP_OPERATORS.has(key)) {
            const inner = sanitizeFilters(value, path);
            if (inner !== undefined) out[key] = inner;
            continue;
        }

        if (ALLOWED_OPERATORS.has(key)) {
            // Un operador suelto sin campo delante, o sobre un campo no
            // permitido, se tira.
            if (!ALLOWED_FILTER_PATHS.has(path.join('.'))) continue;
            const operand = sanitizeOperand(value);
            if (operand !== undefined) out[key] = operand;
            continue;
        }

        // Cualquier otro operador ($sortBy, $publicationState inventado, etc.).
        if (key.startsWith('$')) continue;

        // Como mucho `relacion.campo`; nada más profundo.
        const nextPath = [...path, key];
        if (nextPath.length > 2) continue;

        const inner = sanitizeFilters(value, nextPath);
        if (inner !== undefined) out[key] = inner;
    }

    return Object.keys(out).length ? out : undefined;
}

function sanitizePopulate(value: Json): string[] | undefined {
    const out = toList(value).filter(
        (entry): entry is string => typeof entry === 'string' && ALLOWED_POPULATE.has(entry)
    );
    return out.length ? Array.from(new Set(out)) : undefined;
}

function sanitizeSort(value: Json): string[] | undefined {
    const out: string[] = [];
    for (const entry of toList(value)) {
        if (typeof entry !== 'string') continue;
        const [field, direction = 'asc'] = entry.split(':');
        if (!ALLOWED_SORT_FIELDS.has(field)) continue;
        if (direction !== 'asc' && direction !== 'desc') continue;
        out.push(`${field}:${direction}`);
    }
    return out.length ? out : undefined;
}

/** Solo limit/start, que es lo que usa el botón «Load more». */
function sanitizePagination(value: Json): { limit: number; start?: number } {
    const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;

    const limit = toInt(raw.limit);
    const start = toInt(raw.start);

    return {
        limit: limit === undefined ? DEFAULT_LIMIT : clamp(limit, 1, MAX_LIMIT),
        ...(start === undefined ? {} : { start: clamp(start, 0, MAX_START) }),
    };
}

export type SafePostsQuery = {
    publicationState: 'live';
    filters: Record<string, Json>;
    populate: string[];
    sort: string[];
    pagination: { limit: number; start?: number };
};

/**
 * Construye la query que sí se le manda a Strapi a partir de la del cliente.
 * `publicationState` y el filtro de `publishedAt` no son negociables: se fijan
 * aquí y no se leen nunca de la petición.
 */
export function buildSafePostsQuery(search: string | URLSearchParams): SafePostsQuery {
    const parsed = qs.parse(typeof search === 'string' ? search : search.toString(), {
        ignoreQueryPrefix: true,
        depth: 8,
        arrayLimit: 100,
        parameterLimit: 200,
    }) as Record<string, Json>;

    const filters = sanitizeFilters(parsed.filters);

    return {
        publicationState: 'live',
        filters: {
            publishedAt: { $notNull: true },
            ...(filters ? { $and: [filters] } : {}),
        },
        populate: sanitizePopulate(parsed.populate) ?? DEFAULT_POPULATE,
        sort: sanitizeSort(parsed.sort) ?? DEFAULT_SORT,
        pagination: sanitizePagination(parsed.pagination),
    };
}

/** La query ya serializada, lista para concatenar a la URL de Strapi. */
export function buildSafePostsQueryString(search: string | URLSearchParams): string {
    return qs.stringify(buildSafePostsQuery(search), { encodeValuesOnly: true });
}
