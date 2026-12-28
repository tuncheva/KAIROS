import { z } from "zod";
import { createTRPCRouter, protectedProcedure, type TRPCContext } from "~/server/api/trpc";
import {
  organizations,
  organizationMembers,
  projectCollaborators,
  projects,
  users,
} from "~/server/db/schema";
import { and, eq, inArray, or } from "drizzle-orm";
import { normalizeEmail } from "~/server/email/verificationCodes";
import { consumeLookupBudget } from "~/server/orgs/invitePolicy";

export const userRouter = createTRPCRouter({
  
  getCurrentUser: protectedProcedure
    .query(async ({ ctx }) => {
      const user = await ctx.db.query.users.findFirst({
        where: eq(users.id, ctx.session.user.id),
        columns: {
          id: true,
          name: true,
          email: true,
          image: true,
          bio: true,
          createdAt: true, 
        },
      });

      return user ?? null;
    }),

  
  setPersonalMode: protectedProcedure
    .mutation(async ({ ctx }) => {
      await ctx.db.update(users)
        .set({ usageMode: "personal", activeOrganizationId: null })
        .where(eq(users.id, ctx.session.user.id));

      return { success: true };
    }),

  
  getProfile: protectedProcedure
    .query(async ({ ctx }) => {
      let user:
        | {
            id: string;
            usageMode: (typeof users.$inferSelect)["usageMode"];
            activeOrganizationId: number | null;
            name: string | null;
            email: string;
            bio: string | null;
            image: string | null;
            createdAt: Date;
          }
        | null = null;

      try {
        user =
          (await ctx.db.query.users.findFirst({
          where: eq(users.id, ctx.session.user.id),
          columns: {
            id: true,
            usageMode: true,
            activeOrganizationId: true,
            name: true,
            email: true,
            bio: true,
            image: true,
            createdAt: true,
          },
        })) ?? null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);

        // Backwards-compat: DB may not have been migrated yet.
        if (message.includes("active_organization_id")) {
          const fallback = await ctx.db.query.users.findFirst({
            where: eq(users.id, ctx.session.user.id),
            columns: {
              id: true,
              usageMode: true,
              name: true,
              email: true,
              bio: true,
              image: true,
              createdAt: true,
            },
          });

          if (!fallback) {
            user = null;
          } else {
            user = {
              ...fallback,
              activeOrganizationId: null,
            };
          }
        } else {
          throw err;
        }
      }

      if (!user) {
        return null;
      }

      // Named columns, not the whole `organizations` row. That row carries the
      // permanent `accessCode` — a standing key that joins whoever holds it as a
      // contributor — and the Stripe customer and subscription ids, and this
      // procedure answers every member, guests included. Nothing on the client
      // read either; the code is shown once, to the creator, by `create`.
      const memberships = await ctx.db
        .select({
          organization: {
            id: organizations.id,
            name: organizations.name,
            image: organizations.image,
          },
          role: organizationMembers.role,
          joinedAt: organizationMembers.joinedAt,
          // The eight permission columns are the source of truth for
          // authorization (see `~/lib/permissions`). Returning them lets the
          // client render from the same values the server authorizes on, rather
          // than re-deriving them from the role and drifting when an admin has
          // adjusted an individual flag.
          canAddMembers: organizationMembers.canAddMembers,
          canAssignTasks: organizationMembers.canAssignTasks,
          canCreateProjects: organizationMembers.canCreateProjects,
          canDeleteTasks: organizationMembers.canDeleteTasks,
          canKickMembers: organizationMembers.canKickMembers,
          canManageRoles: organizationMembers.canManageRoles,
          canEditProjects: organizationMembers.canEditProjects,
          canViewAnalytics: organizationMembers.canViewAnalytics,
        })
        .from(organizationMembers)
        .innerJoin(
          organizations,
          eq(organizationMembers.organizationId, organizations.id),
        )
        .where(eq(organizationMembers.userId, ctx.session.user.id));

      // Personal mode has no active membership. Falling through to
      // `memberships[0]` meant a user working personally still had an
      // organisation name and role rendered next to their avatar — see the same
      // fix in `organization.getActive`.
      const activeMembership =
        user.usageMode === "personal"
          ? null
          : user.activeOrganizationId
            ? memberships.find((m) => m.organization.id === user.activeOrganizationId) ?? null
            : memberships[0] ?? null;

      return {
        id: user.id,
        name: user.name,
        email: user.email,
        bio: user.bio,
        image: user.image,
        createdAt: user.createdAt,
        usageMode: user.usageMode,
        activeOrganizationId: user.activeOrganizationId,
        organizations: memberships.map((m) => ({
          id: m.organization.id,
          name: m.organization.name,
          role: m.role,
          joinedAt: m.joinedAt,
        })),
        organization: activeMembership?.organization ?? null,
        role: activeMembership?.role ?? null,
        permissions: activeMembership
          ? {
              canAddMembers: activeMembership.canAddMembers,
              canAssignTasks: activeMembership.canAssignTasks,
              canCreateProjects: activeMembership.canCreateProjects,
              canDeleteTasks: activeMembership.canDeleteTasks,
              canKickMembers: activeMembership.canKickMembers,
              canManageRoles: activeMembership.canManageRoles,
              canEditProjects: activeMembership.canEditProjects,
              canViewAnalytics: activeMembership.canViewAnalytics,
            }
          : null,
      };
    }),


  checkOnboardingStatus: protectedProcedure
    .query(async ({ ctx }) => {
      let user:
        | {
            usageMode: (typeof users.$inferSelect)["usageMode"];
            activeOrganizationId: number | null;
            organizationMemberships: unknown[];
          }
        | null = null;

      try {
        user =
          (await ctx.db.query.users.findFirst({
          where: eq(users.id, ctx.session.user.id),
          columns: {
            usageMode: true,
            activeOrganizationId: true,
          },
          with: {
            organizationMemberships: {
              limit: 1,
            },
          },
        })) ?? null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("active_organization_id")) {
          const fallback = await ctx.db.query.users.findFirst({
            where: eq(users.id, ctx.session.user.id),
            columns: {
              usageMode: true,
            },
            with: {
              organizationMemberships: {
                limit: 1,
              },
            },
          });

          if (!fallback) {
            user = null;
          } else {
            user = {
              ...fallback,
              activeOrganizationId: null,
            };
          }
        } else {
          throw err;
        }
      }

      return {
        needsOnboarding: !user?.usageMode,
        usageMode: user?.usageMode,
        hasOrganization: (user?.organizationMemberships?.length ?? 0) > 0,
        activeOrganizationId: user?.activeOrganizationId ?? null,
      };
    }),


  uploadProfileImage: protectedProcedure
    .input(
      z.object({
        image: z.string().url(),
        filename: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      
      await new Promise((resolve) => setTimeout(resolve, 500));

      await ctx.db.update(users)
        .set({ image: input.image })
        .where(eq(users.id, ctx.session.user.id));

      return {
        success: true,
        imageUrl: input.image,
      };
    }),

  /**
   * The person behind an exact address, for the note-sharing and new-chat
   * dialogs — but only someone the caller may already know about.
   *
   * This answered any signed-in user with the id, name, address and picture of
   * any account, which made it an oracle for who has a KAIROS account and
   * ignored "let people find me by email" (`discoverableByEmail`, off by
   * default). It now follows the rule `organization.lookupInvitee` follows: the
   * account is shown when its holder turned that setting on, or already works
   * with the caller — a shared organization or a shared project. Everyone else
   * gets `null`, the same answer as an address with no account, and every
   * search spends the same daily lookup budget as the invite dialog.
   */
  searchByEmail: protectedProcedure
    .input(z.object({ email: z.string().trim().email().max(255) }))
    .query(async ({ ctx, input }) => {
      const callerId = ctx.session.user.id;
      await consumeLookupBudget(callerId);

      const [person] = await ctx.db
        .select({
          id: users.id,
          name: users.name,
          email: users.email,
          image: users.image,
          discoverable: users.discoverableByEmail,
        })
        .from(users)
        .where(eq(users.email, normalizeEmail(input.email)))
        .limit(1);

      if (!person) return null;

      const visible =
        person.id === callerId ||
        person.discoverable ||
        (await worksWith(ctx.db, callerId, person.id));
      if (!visible) return null;

      return { id: person.id, name: person.name, email: person.email, image: person.image };
    }),
});

/**
 * Whether two accounts already work together: a shared organization, or a
 * project both of them own or collaborate on.
 */
async function worksWith(db: TRPCContext["db"], a: string, b: string): Promise<boolean> {
  const orgsOfA = db
    .select({ id: organizationMembers.organizationId })
    .from(organizationMembers)
    .where(eq(organizationMembers.userId, a));
  const [sharedOrg] = await db
    .select({ id: organizationMembers.organizationId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.userId, b), inArray(organizationMembers.organizationId, orgsOfA)))
    .limit(1);
  if (sharedOrg) return true;

  const projectsOf = (userId: string) =>
    db
      .select({ id: projects.id })
      .from(projects)
      .where(
        or(
          eq(projects.createdById, userId),
          inArray(
            projects.id,
            db
              .select({ id: projectCollaborators.projectId })
              .from(projectCollaborators)
              .where(eq(projectCollaborators.collaboratorId, userId)),
          ),
        ),
      );
  const [sharedProject] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(inArray(projects.id, projectsOf(a)), inArray(projects.id, projectsOf(b))))
    .limit(1);
  return Boolean(sharedProject);
}