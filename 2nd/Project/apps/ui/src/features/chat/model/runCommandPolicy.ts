/** Run cancellation and final approval-outcome policies shared by commands. */
import type { ApprovalOutcome, ApprovalRequest, RunSnapshot } from "@securecode/contracts";
import { ApiClientError } from "../../../api/apiErrors.js";

export function isRejectedRequest(error: unknown): boolean {
    return error instanceof ApiClientError && ["request", "unauthorized", "forbidden"].includes(error.kind);
}

export function isCancelable(snapshot: RunSnapshot): boolean {
    return snapshot.status === "queued" || snapshot.status === "running" || snapshot.status === "awaiting_approval";
}

export function toApprovalOutcomeStatus(status: ApprovalRequest["status"]): ApprovalOutcome["status"] | null {
    switch (status) {
        case "approved":
        case "rejected":
        case "expired":
        case "cancelled":
            return status;
        case "pending":
            return null;
    }
}
