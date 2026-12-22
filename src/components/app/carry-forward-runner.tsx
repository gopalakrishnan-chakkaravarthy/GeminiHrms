"use client";

import { useEffect } from "react";
import { runCarryForwardLogicAction } from "@/app/dashboard/actions";

export function CarryForwardRunner() {
  useEffect(() => {
    runCarryForwardLogicAction().catch((error: unknown) => {
      console.error("Failed to run carry-forward action:", error);
    });
  }, []);

  return null;
}
