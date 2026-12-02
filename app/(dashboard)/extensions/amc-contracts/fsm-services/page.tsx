import { redirect } from "next/navigation";

/* The service mapping is a tab of AMC -> FSM mapping since 2 Dec 2026; old links land on it. */
export default function FsmServiceMappingRoute() {
  redirect("/extensions/amc-contracts/fsm?tab=services");
}
