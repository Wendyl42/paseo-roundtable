// Use the plugin's installed TypeScript compiler so tests exercise the same sources
// without emitting a second copy of the plugin or touching the user's daemon.
const ts = require("typescript");
const fs = require("node:fs");

require.extensions[".ts"] = (mod, file) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      inlineSourceMap: true,
    },
  });
  mod._compile(outputText, file);
};
