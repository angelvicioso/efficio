import { redirect } from "next/navigation";

/** Rates moved under Preferences (S-063); old links still work. */
export default async function OldRatesPage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  redirect(`/o/${org}/preferences/rates`);
}
