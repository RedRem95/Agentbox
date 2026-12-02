// Must be the first import: zod probes for eval() to speed up parsing, and the server's
// Content-Security-Policy forbids eval. jitless skips the probe.
import { z } from "zod";

z.config({ jitless: true });
