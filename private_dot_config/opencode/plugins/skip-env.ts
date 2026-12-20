// SKIP_ENV_VALIDATION=1 nos shells do OpenCode (Next.js/tsc/lint/prisma).
// Mesmo mecanismo do plugin rtk.ts: hook create.before do shell.
export default {
  id: "skip-env-validation",
  async setup(ctx: any) {
    await ctx?.shell?.hook?.("create.before", (e: any) => {
      if (!e) return
      if (!e.env) e.env = {}
      e.env.SKIP_ENV_VALIDATION = "1"
    })
  },
}
