import { allowTableAction, allowTableRead, type ControlGate, defineRole } from "@aooth/arbac";

import { Comment } from "../models/comment.as";
import { Document } from "../models/document.as";
import { Project } from "../models/project.as";
import { Task } from "../models/task.as";
import { DemoUser } from "../models/user.as";
import type { ArbacDbScope, UserAttrs } from "./attrs";
import { PROJ_TASK_MEMBER, PROJ_USER_MEMBER } from "./projections";
import { selfName, tenantFilter, tenantSet } from "./scopes";

const memberControls: Record<string, ControlGate> = {
  $groupBy: false,
  $having: false,
};

export const memberRole = defineRole<UserAttrs, ArbacDbScope>()
  .id("member")
  .name("Contributor")
  .describe("Tenant-scoped reads via project membership; act on assigned tasks; own comments")
  .use(
    allowTableRead<UserAttrs, ArbacDbScope<typeof DemoUser>>("users", {
      scope: (attrs) => ({
        filter: tenantFilter(attrs),
        projection: PROJ_USER_MEMBER,
        controls: memberControls,
      }),
    }),
    // Owner-self branch deliberately spans tenants so the UNION test can observe broadening.
    allowTableRead<UserAttrs, ArbacDbScope<typeof Project>>("projects", {
      scope: (attrs) => ({
        filter: {
          $or: [
            { ...tenantFilter(attrs), visibility: { $in: ["public", "team"] } },
            { ownerUsername: selfName(attrs) },
          ],
        },
        controls: memberControls,
      }),
    }),
    allowTableRead<UserAttrs, ArbacDbScope<typeof Task>>("tasks", {
      scope: (attrs) => ({
        filter: {
          ...tenantFilter(attrs),
          $or: [{ creatorUsername: selfName(attrs) }, { assigneeUsername: selfName(attrs) }],
        },
        projection: PROJ_TASK_MEMBER,
        controls: memberControls,
      }),
    }),
    allowTableAction<UserAttrs, ArbacDbScope<typeof Task>>(
      "tasks",
      ["markDone", "markInProgress"],
      {
        scope: (attrs) => ({
          filter: { ...tenantFilter(attrs), assigneeUsername: selfName(attrs) },
        }),
      },
    ),
    allowTableAction<UserAttrs, ArbacDbScope<typeof Task>>("tasks", ["new"], {
      scope: (attrs) => ({
        filter: { ...tenantFilter(attrs), assigneeUsername: selfName(attrs) },
        set: {
          ...tenantSet(attrs),
          creatorUsername: selfName(attrs),
          assigneeUsername: selfName(attrs),
          status: "open",
        },
        // The form's `projectId` must be a project the member can read.
        checkRefs: ["projectId"],
      }),
    }),
    allowTableRead<UserAttrs, ArbacDbScope<typeof Comment>>("comments", {
      scope: (attrs) => ({ filter: tenantFilter(attrs), controls: memberControls }),
    }),
    allowTableAction<UserAttrs, ArbacDbScope<typeof Comment>>(
      "comments",
      ["insert", "update", "remove"],
      {
        scope: (attrs) => ({
          filter: { ...tenantFilter(attrs), authorUsername: selfName(attrs) },
          set: { ...tenantSet(attrs), authorUsername: selfName(attrs) },
        }),
      },
    ),
    allowTableRead<UserAttrs, ArbacDbScope<typeof Document>>("documents", {
      scope: (attrs) => ({
        filter: { ...tenantFilter(attrs), classification: { $ne: "confidential" } },
        controls: memberControls,
      }),
    }),
  )
  .allow("auth", "handover.trigger")
  // Every signed-in contributor may change their OWN password. The guarded
  // /auth/change-password trigger, the @Workflow body, and every flow step all
  // resolve to the "auth.change-password" resource, so a single wildcard grant
  // authorises the whole flow. An SSO-only deployment simply omits this grant —
  // no on/off opts flag.
  .allow("auth.change-password", "*")
  // Every signed-in contributor may add a second factor to their OWN account.
  // Same single-wildcard-grant model as change-password: the guarded
  // /auth/add-mfa trigger, the @Workflow body, and the arbac-gated flow steps
  // all resolve to "auth.add-mfa". Omit to disable.
  .allow("auth.add-mfa", "*")
  // Manage one's OWN sessions: list (read) + revoke a device / log out others
  // (revoke). `readAny` (another user's sessions) is admin-only, omitted here.
  .allow("auth.sessions", "read")
  .allow("auth.sessions", "revoke")
  // Rate-limit demo (RL.spec.md): the guarded user-keyed quota route.
  .allow("rl-demo", "quota")
  .build();
