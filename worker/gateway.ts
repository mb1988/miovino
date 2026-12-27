import { WorkerEntrypoint } from 'cloudflare:workers'
import { callForGateway, type AiEnv, type AiRequest, type ProviderId } from './ai'

/**
 * Lends this Worker's free AI to the other copy of the app, through a service binding only: a named entrypoint has
 * no public URL. It takes a prompt and returns the answer; it reads no database, and the keys never leave here.
 * The caller checks its own login before calling.
 */
export class AiGateway extends WorkerEntrypoint<AiEnv> {
  generate(provider: ProviderId, req: AiRequest) {
    return callForGateway(this.env, provider, req)
  }
}
