import { ArbacResource, AsArbacDbReadableController } from "@aooth/arbac-moost";
import { DbActionsFrom, ReadableController } from "@atscript/moost-db";

import { TaskDict } from "../models/task-dict.as";
import { TasksController } from "./tasks.controller";

// A read-only @db.view under the ARBAC readable controller: `/meta`,
// `hasField` and the row scope all go through the view. (A view under the
// writing AsArbacDbController must be `@db.view.writable` — moost-db refuses
// any other at boot.)
//
// It also lists the tasks' own row actions on its rows (`@DbActionsFrom`):
// each verdict, form and execution belongs to TasksController — evaluated
// under the caller's grants on `tasks`, never this view's.
@ReadableController(TaskDict)
@ArbacResource("task-dict")
@DbActionsFrom(() => TasksController, { actions: ["markDone", "markDoneMany"] })
export class TaskDictController extends AsArbacDbReadableController<typeof TaskDict> {}
