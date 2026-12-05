import { redirect } from "next/navigation";
import { orgHomePath } from "@/lib/solo-mode";

// The Projects pages are disabled: agents are the product, and an agent's
// page is its builder. A stale link or a bookmark lands on the org's home
// (the Agents list; the Account surface in Solo) instead.
export default function ProjectsLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: { orgSlug: string };
}) {
  redirect(orgHomePath(params.orgSlug));
  return children;
}
