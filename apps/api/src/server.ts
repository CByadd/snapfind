import { migrate } from './migrate.js'
import { buildApp } from './app.js'
import { purgeExpired } from './retention.js'

await migrate()
const app = await buildApp()
await app.listen({ port: Number(process.env.PORT ?? 3000), host: '0.0.0.0' })

// Retention: at start and every 6 h (events expire in days, so precision doesn't matter)
const sweep = () => purgeExpired((m) => app.log.info(m)).catch((e) => app.log.error(e))
sweep()
setInterval(sweep, 6 * 3600_000).unref()

