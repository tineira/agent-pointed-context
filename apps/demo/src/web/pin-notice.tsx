/**
 * The pin notice through MCP Events (TIN-1084, experimental), on Pulse's Agents screen: an agent's client (ChatGPT, in
 * a Work chat or a dot) asked to be told when the person points that agent. Pulse then sends it a notice with no content,
 * and the agent reads the pin with get_current_view. One card per Direct agent with a subscription, each subscription by
 * its callback's host only (M14), with Turn off (M10). Nothing shows while no agent has one.
 */
import { useState } from "react";
import type { Api, GrantState } from "./api.ts";
import { pinNoticeLine, pinNoticeTitle } from "./pin-notice-copy.ts";

export function PinNoticeList(props: { api: Api; grants: GrantState[]; names: Map<string, string>; onChanged: () => void }) {
  const shown = props.grants.filter((g) => (g.events?.length ?? 0) > 0);
  if (!shown.length) return null;
  return (
    <section className="card">
      <h2>Pin notice</h2>
      <p className="hint">
        When you point one of these agents, Pulse tells its app that something was pinned, with no content: the agent then reads the pin here, as it does when it is working. Each notice may start a run in that app. Turn off ends it; the agent can ask again.
      </p>
      {shown.map((g) => (
        <PinNotice key={g.id} api={props.api} grant={g} name={props.names.get(g.id) ?? g.label} onChanged={props.onChanged} />
      ))}
    </section>
  );
}

function PinNotice(props: { api: Api; grant: GrantState; name: string; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const subs = props.grant.events ?? [];
  const turnOff = async (id: string) => {
    if (busy) return;
    setBusy(id);
    setNote(null);
    try {
      const r = await props.api.eventsOff(props.grant.id, id);
      setNote(r.ok ? "Turned off." : r.error === "unknown_grant" ? "This agent is gone." : "It was already off.");
    } catch {
      setNote("Couldn't reach Pulse.");
    } finally {
      setBusy(null);
      props.onChanged();
    }
  };
  return (
    <div className="mt-2 rounded-lg border border-line px-3 py-2 text-sm" id={`pin-notice-${props.grant.id}`}>
      <p className="m-0 font-medium">{props.name}</p>
      <p className="m-0">{pinNoticeTitle(subs)}</p>
      <ul className="m-0 mt-1 flex list-none flex-col gap-2 p-0">
        {subs.map((s) => {
          const line = pinNoticeLine(s);
          return (
            <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-mono">{line.host}</span>
              <span className="text-muted">{line.created}</span>
              <span>{line.status}</span>
              <span className="text-muted">{line.last}</span>
              <button type="button" disabled={busy !== null} onClick={() => void turnOff(s.id)}>
                Turn off
              </button>
            </li>
          );
        })}
      </ul>
      {note && (
        <p className="m-0 mt-1" role="status">
          {note}
        </p>
      )}
    </div>
  );
}
