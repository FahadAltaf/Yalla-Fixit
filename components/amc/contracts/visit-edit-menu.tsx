"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { ChevronDown, SquarePen } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

/*
  Edit on every visit page (30 Nov 2026, the user): "the client asks for
  another date but we don't know where we can change it". One Edit button in
  the header lists what can be changed on this visit; each item opens the
  tab that holds it and, where there is one, that section's own edit dialog.

  The header and the sections are separate components, so the header asks
  by key: requestEdit("ppm-crew") and the Crew & time section, mounted now
  or when its tab first opens, opens its dialog. A request nobody takes in a
  few seconds is dropped, so it never opens a dialog later by surprise.
*/

const EVENT = "amc:edit-request";
const FRESH_MS = 5000;

/** What a request may carry: the client's other date for the crew and time dialog. */
export interface EditRequestPayload {
  date?: string | null;
  reason?: string | null;
}

let pending: { key: string; at: number; payload: EditRequestPayload } | null = null;

export function requestEdit(key: string, payload: EditRequestPayload = {}) {
  pending = { key, at: Date.now(), payload };
  window.dispatchEvent(new CustomEvent<{ key: string; payload: EditRequestPayload }>(EVENT, { detail: { key, payload } }));
}

/** Opens a section's edit dialog when the header's Edit menu asks for `key`. */
export function useEditRequest(key: string, open: (payload: EditRequestPayload) => void, enabled = true) {
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  });
  useEffect(() => {
    if (!enabled) return;
    const take = (payload: EditRequestPayload) => {
      pending = null;
      openRef.current(payload);
    };
    if (pending?.key === key && Date.now() - pending.at < FRESH_MS) take(pending.payload);
    const onRequest = (e: Event) => {
      const detail = (e as CustomEvent<{ key: string; payload: EditRequestPayload }>).detail;
      if (detail?.key === key) take(detail.payload);
    };
    window.addEventListener(EVENT, onRequest);
    return () => window.removeEventListener(EVENT, onRequest);
  }, [key, enabled]);
}

export interface VisitEditItem {
  key: string;
  label: string;
  description: string;
  icon: ReactNode;
  onSelect: () => void;
}

/** The header's Edit button: what can be changed on this visit. Nothing to change, no button. */
export function VisitEditMenu({ items, disabled = false }: { items: VisitEditItem[]; disabled?: boolean }) {
  if (!items.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" disabled={disabled}>
          <SquarePen className="size-4" />
          Edit
          <ChevronDown className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {items.map((item) => (
          <DropdownMenuItem key={item.key} onSelect={item.onSelect}>
            {item.icon}
            <span className="grid">
              <span>{item.label}</span>
              <span className="text-muted-foreground text-xs">{item.description}</span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
