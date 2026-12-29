// Exit at the HTTP boundary without giving shutdown hooks a chance to flush.
import { MockAdapter, textResponse } from "./harness.ts"
import { bridge } from "./http-harness.ts"

const h = await bridge(new MockAdapter([textResponse("answer-one")]), process.argv[2])
const response = await h.send("question-one")
console.log(await response.text())
process.exit(0)
