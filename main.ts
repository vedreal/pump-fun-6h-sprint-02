// pump-fun-6h-sprint-02: a launch sniper for the agent-fun/replay/v2 pump.fun replay.
//
// The grader runs `node /bot/main.ts`. The strategy lives in strategy.ts; the SDK shim is the
// kit's sdk/ts/agentfun-bot.ts, vendored byte for byte in vendor/.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
