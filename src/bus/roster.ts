import { parseRoster, type RosterSession } from "../core/index";
import { callErisBus, type ErisCallOptions } from "./exec";

/** The sessions live on the event bus, or null when there is no roster to read. */
export async function readBusRoster(options: ErisCallOptions): Promise<RosterSession[] | null> {
  const result = await callErisBus(options, ["roster"]);
  return "refused" in result ? null : parseRoster(result.reply);
}
