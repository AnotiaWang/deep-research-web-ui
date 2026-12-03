const legacyAiPackages = new Set([
  'ai',
  '@ai-sdk/deepseek',
  '@ai-sdk/openai',
  '@ai-sdk/openai-compatible',
  '@ai-sdk/provider-utils',
  '@ai-sdk/react',
  '@ai-sdk/ui-utils',
  '@openrouter/ai-sdk-provider',
])

function readPackage(pkg) {
  const peer = pkg.peerDependencies?.zod
  if (legacyAiPackages.has(pkg.name) && /^\^3\.\d+\.\d+$/.test(peer ?? '')) {
    // SDK 4 and its providers still require Zod 3 for their own response schemas.
    // Resolve it locally so the app and providers supporting Zod 4 can share Zod 4.
    pkg.dependencies = { ...pkg.dependencies, zod: '3.25.76' }
    delete pkg.peerDependencies.zod
  }
  return pkg
}

module.exports = { hooks: { readPackage } }
