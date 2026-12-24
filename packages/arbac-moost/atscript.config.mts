import { AnnotationSpec, defineConfig } from "@atscript/core";
import dbPlugin from "@atscript/db/plugin";
import mongoPlugin from "@atscript/db-mongo/plugin";
import ts from "@atscript/typescript";
import arbacPlugin from "./src/plugin";

export default defineConfig({
  rootDir: "src",
  plugins: [ts(), dbPlugin(), mongoPlugin(), arbacPlugin()],
  format: "dts",
  unknownAnnotation: "warn",
  // Stand-ins for atscript-ui's `@ui.valueHelp` (a dictionary binding) and the keys naming its
  // fields: the overlay prunes them by name, and arbac-moost does not import the ui plugin.
  annotations: {
    ui: {
      valueHelp: {
        $self: new AnnotationSpec({
          argument: [
            { name: "target", type: "ref" },
            { name: "field", type: "string" },
            { name: "filter", type: "query", optional: true },
          ],
        }),
        fill: new AnnotationSpec({
          multiple: true,
          mergeStrategy: "replace",
          argument: [
            { name: "local", type: "string" },
            { name: "targetField", type: "string" },
          ],
        }),
        column: new AnnotationSpec({
          multiple: true,
          mergeStrategy: "replace",
          argument: { name: "field", type: "string" },
        }),
        label: new AnnotationSpec({
          argument: [
            { name: "field", type: "string" },
            { name: "arrangement", type: "string", optional: true },
          ],
        }),
      },
    },
  },
});
