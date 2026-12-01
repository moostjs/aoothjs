import { allowTableAction, allowTableRead, allowTableWrite, defineRole } from "@aooth/arbac";

import { AuditEntry } from "../models/audit.as";
import { Comment } from "../models/comment.as";
import { Department } from "../models/department.as";
import { Document } from "../models/document.as";
import { Project } from "../models/project.as";
import { Task } from "../models/task.as";
import { Tenant } from "../models/tenant.as";
import { DemoUser } from "../models/user.as";
import { ASSIGN_ANY_ROLE_ACTION } from "./assignable-roles";
import type { ArbacDbScope, UserAttrs } from "./attrs";

export const superadminRole = defineRole<UserAttrs, ArbacDbScope>()
  .id("superadmin")
  .name("Super Admin")
  .describe("Cross-tenant god mode; for ops & migration")
  .use(
    allowTableWrite<UserAttrs, ArbacDbScope<typeof Tenant>>("tenants"),
    allowTableWrite<UserAttrs, ArbacDbScope<typeof DemoUser>>("users"),
    allowTableAction<UserAttrs, ArbacDbScope<typeof DemoUser>>("users", [
      "assignRoles",
      // Lifts the tenant-admin limit on which roles `assignRoles` may grant.
      ASSIGN_ANY_ROLE_ACTION,
      "lock",
      "unlock",
    ]),
    allowTableWrite<UserAttrs, ArbacDbScope<typeof Department>>("departments"),
    allowTableWrite<UserAttrs, ArbacDbScope<typeof Project>>("projects"),
    allowTableWrite<UserAttrs, ArbacDbScope<typeof Task>>("tasks"),
    allowTableAction<UserAttrs, ArbacDbScope<typeof Task>>("tasks", [
      "new",
      "markDone",
      "markInProgress",
      "archive",
      "assign",
      "delete",
    ]),
    allowTableWrite<UserAttrs, ArbacDbScope<typeof Comment>>("comments"),
    allowTableWrite<UserAttrs, ArbacDbScope<typeof Document>>("documents"),
    allowTableRead<UserAttrs, ArbacDbScope<typeof AuditEntry>>("audit"),
  )
  .build();
