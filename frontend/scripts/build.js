const { spawnSync } = require("child_process");

const reactScriptsBuild = require.resolve("react-scripts/scripts/build");
const result = spawnSync(process.execPath, [reactScriptsBuild], {
  stdio: "inherit",
  env: {
    ...process.env,
    INLINE_RUNTIME_CHUNK: "false",
  },
});

if (result.error) {
  console.error("Failed to start production build:", result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
