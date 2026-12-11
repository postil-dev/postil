"use client";

import { useActionState, useEffect } from "react";
import { useRouter } from "next/navigation";

import { saveDataResidency } from "./actions";
import type { DataResidency } from "@/lib/data-residency";
import { DATA_RESIDENCY_PLACEMENT } from "@/lib/data-residency";

export function DataResidencyForm({ slug, selected, continueTo }: {
  slug: string;
  selected: DataResidency;
  continueTo?: string;
}) {
  const [state, action, pending] = useActionState(saveDataResidency, null);
  const router = useRouter();
  useEffect(() => {
    if (state?.status === "success" && continueTo) router.replace(continueTo);
  }, [state, continueTo, router]);

  return (
    <form action={action} className="card space-y-4 p-5">
      <input type="hidden" name="slug" value={slug} />
      <fieldset disabled={pending} className="space-y-3">
        <legend className="font-medium">Requested data residency</legend>
        <p className="text-sm text-charcoal/70">Choose a preference for this organization.</p>
        {(["eu", "us"] as const).map((region) => (
          <label key={region} className="flex cursor-pointer items-center gap-3 rounded-card border border-stone/70 px-3 py-3 text-sm">
            <input type="radio" name="dataResidency" value={region} defaultChecked={selected === region}
              className="h-4 w-4 accent-[#2F6F4E] focus-visible:outline focus-visible:outline-2 focus-visible:outline-gate" />
            <span>{region === "eu" ? "European Union (EU)" : "United States (US)"}</span>
          </label>
        ))}
      </fieldset>
      <p className="text-sm text-charcoal/70">
        Primary database placement: {DATA_RESIDENCY_PLACEMENT}, outside the EU and US. This preference does not move existing data or change where new data is stored.
      </p>
      <p className="text-xs text-charcoal/60">Status: regional placement pending.</p>
      <button type="submit" disabled={pending} className="btn-primary disabled:opacity-50">
        {pending ? "Saving..." : continueTo ? "Save and continue" : "Save preference"}
      </button>
      {state && <p role={state.status === "error" ? "alert" : "status"}
        className={state.status === "error" ? "text-sm text-rust" : "text-sm text-gate"}>
        {state.message}
      </p>}
    </form>
  );
}
