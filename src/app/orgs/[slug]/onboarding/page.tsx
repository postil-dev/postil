import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { requireOrgMembership } from "@/lib/org-access";
import { primaryDatabasePlacement } from "@/lib/regional-ingress";
import { DataResidencyForm } from "../data-residency-form";

export const metadata: Metadata = { title: "Choose data residency", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function ResidencyOnboarding({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { org, membership } = await requireOrgMembership(slug);
  if (membership.role !== "admin") notFound();
  return (
    <main className="mx-auto max-w-2xl px-5 py-12">
      <p className="eyebrow">Organization setup</p>
      <h1 className="serif-display mt-2 text-3xl">Choose data residency for {org.name}</h1>
      <p className="my-5 text-sm text-charcoal/70">Select EU or US for this organization. New organizations default to EU.</p>
      <DataResidencyForm slug={org.slug} selected={org.dataResidency as "eu" | "us"}
        placement={primaryDatabasePlacement()}
        continueTo={`/orgs/${encodeURIComponent(org.slug)}`} />
      <Link className="mt-5 inline-block text-sm text-rust underline" href={`/orgs/${encodeURIComponent(org.slug)}`}>
        Skip for now
      </Link>
    </main>
  );
}
