// GET    /api/admin-pujol/articles/:id  → one article
// PUT    /api/admin-pujol/articles/:id  → update
// DELETE /api/admin-pujol/articles/:id  → move to trash
export const prerender = false;

import type { APIRoute } from 'astro';
import { requireAdmin } from '../../../../lib/admin-guard';
import { TranslatedContentError } from '../../../../lib/translation-guard';
import { getDB, ensureSchema, getArticle, updateArticle, deleteArticle } from '../../../../lib/blog-db';
import { articleDateForStatusChange, parisToday, resolveArticleStatus } from '../../../../lib/blog-workflow';

export const GET: APIRoute = async ({ request, params }) => {
  const admin = await requireAdmin(request);
  if (!admin) return new Response('Unauthorized', { status: 401 });
  const db = await getDB();
  await ensureSchema(db);
  const article = await getArticle(db, Number(params.id));
  if (!article) return new Response('Not found', { status: 404 });
  return Response.json(article);
};

export const PUT: APIRoute = async ({ request, params }) => {
  const admin = await requireAdmin(request);
  if (!admin) return new Response('Unauthorized', { status: 401 });
  const db = await getDB();
  await ensureSchema(db);
  const id = Number(params.id);
  const existing = await getArticle(db, id);
  if (!existing) return new Response('Not found', { status: 404 });
  const input = await request.json().catch(() => ({})) as any;
  let status;
  try { status = resolveArticleStatus(existing.status, input.status_action); }
  catch (error: any) { return new Response(error.message, { status: 400 }); }
  const requestedDate = typeof input.article_date === 'string' && input.article_date.trim()
    ? input.article_date.trim()
    : existing.article_date;
  const article_date = articleDateForStatusChange(existing.status, status, requestedDate, parisToday());
  let updated;
  try { updated = await updateArticle(db, id, { ...input, status, article_date }); }
  catch (e) { if (e instanceof TranslatedContentError) return new Response(e.message, { status: 422 }); throw e; }
  if (!updated) return new Response('Not found', { status: 404 });
  return Response.json(updated);
};

export const DELETE: APIRoute = async ({ request, params }) => {
  const admin = await requireAdmin(request);
  if (!admin) return new Response('Unauthorized', { status: 401 });
  const db = await getDB();
  await ensureSchema(db);
  const ok = await deleteArticle(db, Number(params.id));
  return Response.json({ ok });
};
