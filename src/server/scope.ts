import { requireAdmin, requireBusinessOwner } from './auth.ts';
import type { RequestContext } from './context.ts';
import { maybeOne } from './db/client.ts';
import { HttpError, parseId, type RouteParams } from './http.ts';

/**
 * Who is acting on which clinic. A clinic's own user acts on the clinic of their session; a Kartha
 * admin acts on the clinic named in the URL (/api/admin/clinics/:businessId/…). Both reach the same
 * handlers, queries and rules, so the admin dashboard has no copy of anything, and a handler only
 * ever uses `scope.businessId`.
 */
export type Scope = { businessId: string; actor: 'clinic' | 'admin'; userId: string };

export type ScopedHandler = (ctx: RequestContext, params: RouteParams, scope: Scope) => Promise<Response>;

/** A clinic route: the signed-in owner's own clinic, refused while the clinic is deactivated. */
export function forClinic(handler: ScopedHandler) {
  return async (ctx: RequestContext, params: RouteParams): Promise<Response> => {
    const owner = await requireBusinessOwner(ctx);
    return handler(ctx, params, { businessId: owner.businessId, actor: 'clinic', userId: owner.userId });
  };
}

/** The same route for a Kartha admin, on any clinic (including a deactivated one). */
export function forAdmin(handler: ScopedHandler) {
  return async (ctx: RequestContext, params: RouteParams): Promise<Response> => {
    const admin = await requireAdmin(ctx);
    const businessId = parseId(params.businessId, 'Clinic');
    if (!maybeOne(await ctx.deps.db.query(`SELECT 1 FROM businesses WHERE id = $1`, [businessId]))) throw new HttpError(404, 'not_found', 'Clinic not found.');
    return handler(ctx, params, { businessId, actor: 'admin', userId: admin.userId });
  };
}
