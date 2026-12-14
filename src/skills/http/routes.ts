import { Hono } from 'hono';
import type { AuthService } from '@/auth/application/auth-service.ts';
import type { Config } from '@/config/index.ts';
import { AppError } from '@/errors.ts';
import { ok, okEmpty } from '@/http/envelope.ts';
import { requireAuth } from '@/http/middleware/require-auth.ts';
import { requireCsrf } from '@/http/middleware/require-csrf.ts';
import { requirePasswordChanged } from '@/http/middleware/require-password-changed.ts';
import { requireSuperAdmin } from '@/http/middleware/require-role.ts';
import { clientIp, requestMeta } from '@/http/request-meta.ts';
import type { AppEnv } from '@/http/types.ts';
import { parseJsonBody } from '@/http/validate.ts';
import type { SkillRecord } from '../domain/skill.ts';
import type { SkillService } from '../application/skill-service.ts';
import { CreateSkillBodySchema, UpdateSkillBodySchema } from './schemas.ts';

export interface SkillRoutesDeps {
  readonly skills: SkillService;
  readonly auth: AuthService;
  readonly config: Config;
}

export function skillRoutes(deps: SkillRoutesDeps): Hono<AppEnv> {
  const { skills, auth, config } = deps;
  const routes = new Hono<AppEnv>();

  const user = new Hono<AppEnv>();
  user.use('/skills', requireAuth(auth, config));
  user.use('/skills', requirePasswordChanged());
  user.get('/skills', async (c) => {
    const items = await skills.listEnabled();
    return c.json(ok({ items }));
  });
  routes.route('/', user);

  const admin = new Hono<AppEnv>();
  admin.use('*', requireCsrf(config));
  admin.use('*', requireAuth(auth, config));
  admin.use('*', requirePasswordChanged());
  admin.use('*', requireSuperAdmin());

  admin.get('/skills', async (c) => {
    const items = await skills.list();
    return c.json(ok({ items: items.map(toWireSkill) }));
  });

  admin.post('/skills', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    const body = await parseJsonBody(c, CreateSkillBodySchema);
    const created = await skills.create(
      {
        ...(body.slug !== undefined ? { slug: body.slug } : {}),
        name: body.name,
        ...(body.description !== undefined ? { description: body.description } : {}),
        body: body.body,
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
      },
      caller.user.id,
      requestMeta(c, clientIp(c, config)),
    );
    return c.json(ok(toWireSkill(created), 'Skill created.'), 201);
  });

  admin.patch('/skills/:id', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    const body = await parseJsonBody(c, UpdateSkillBodySchema);
    const updated = await skills.update(
      c.req.param('id'),
      {
        ...(body.slug !== undefined ? { slug: body.slug } : {}),
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.body !== undefined ? { body: body.body } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
      },
      caller.user.id,
      requestMeta(c, clientIp(c, config)),
    );
    return c.json(ok(toWireSkill(updated), 'Skill updated.'));
  });

  admin.delete('/skills/:id', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    await skills.remove(
      c.req.param('id'),
      caller.user.id,
      requestMeta(c, clientIp(c, config)),
    );
    return c.json(okEmpty('Skill deleted.'));
  });

  routes.route('/admin', admin);

  return routes;
}

function toWireSkill(skill: SkillRecord) {
  return {
    id: skill.id,
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    body: skill.body,
    enabled: skill.enabled,
    sortOrder: skill.sortOrder,
    createdAt: skill.createdAt.toISOString(),
    updatedAt: skill.updatedAt.toISOString(),
  };
}
