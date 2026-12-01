import { allowTableRead, defineRole } from "@aooth/arbac";

import { DemoUser } from "../models/user.as";
import type { ArbacDbScope, UserAttrs } from "./attrs";
import { PROJ_USER_SELF } from "./projections";
import { selfName } from "./scopes";

export const guestRole = defineRole<UserAttrs, ArbacDbScope>()
  .id("guest")
  .name("Guest")
  .describe("Login only; read own user record")
  .use(
    allowTableRead<UserAttrs, ArbacDbScope<typeof DemoUser>>("users", {
      scope: (attrs) => ({
        filter: { username: selfName(attrs) },
        projection: PROJ_USER_SELF,
      }),
    }),
  )
  .build();
