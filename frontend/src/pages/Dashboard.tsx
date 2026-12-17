/**
 * Dashboard.tsx
 *
 * Landing page: connect the wallet, browse the job list, and open a job by
 * its on-chain id. The list comes from `GET /api/jobs`.
 *
 * The list can be narrowed by status and by skill tag (issue #70); the tag is
 * sent as `?tag=<slug>` and both filters are applied by the API, so pagination
 * stays correct instead of filtering a page client-side.
 *
 * A connected wallet can also bookmark a job (issue #71). "Saved only" swaps
 * the rendered list for the bookmark list, which is already complete, so the
 * pagination control is hidden while it is on.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import Layout from "../components/Layout";
import StatusBadge from "../components/StatusBadge";
import AddressField from "../components/AddressField";
import FiatEstimate from "../components/FiatEstimate";
import JobListSkeleton from "../components/JobListSkeleton";
import {
  assignFreelancer,
  authenticate,
  cancelJob,
  fetchJobs,
  fetchProposals,
  fetchReminders,
  submitProposal,
  type JobApi,
  type ProposalApi,
  type ReminderApi,
} from "../lib/api";
import { SKILL_TAGS, tagLabel } from "../lib/tags";
import { useSavedJobs } from "../hooks/useSavedJobs";
import { useWallet } from "../hooks/wallet-context";
import { useDebounce } from "../hooks/useDebounce";
import { parseEscrowId } from "../lib/escrowId";
import { formatDate, formatRemaining } from "../lib/time";

const PAGE_SIZE = 10;
const STATUSES = [
  "CREATED",
  "FUNDED",
  "ACTIVE",
  "COMPLETED",
  "DISPUTED",
  "REFUNDED",
  "CANCELLED",
];
const ASSET_OPTIONS = ["USDC", "XLM"];
const SORT_FIELDS = [
  { value: "createdAt", label: "Created date" },
  { value: "totalAmount", label: "Total amount" },
  { value: "title", label: "Title" },
  { value: "updatedAt", label: "Updated at" },
];
const DASHBOARD_FILTER_KEYS = [
  "status",
  "tag",
  "q",
  "sort",
  "asset",
  "createdAfter",
  "createdBefore",
  "sortBy",
  "sortOrder",
] as const;

interface DashboardFilterState {
  status: string;
  tag: string;
  q: string;
  sort: string;
  asset: string;
  createdAfter: string;
  createdBefore: string;
  sortBy: string;
  sortOrder: string;
}

function readDashboardFilters(): DashboardFilterState {
  const params =
    typeof window === "undefined"
      ? new URLSearchParams()
      : new URLSearchParams(window.location.search);
  return {
    status: params.get("status") ?? "",
    tag: params.get("tag") ?? "",
    q: params.get("q") ?? "",
    sort: params.get("sort") ?? "",
    asset: params.get("asset") ?? "",
    createdAfter: params.get("createdAfter") ?? "",
    createdBefore: params.get("createdBefore") ?? "",
    sortBy: params.get("sortBy") ?? "",
    sortOrder: params.get("sortOrder") ?? "",
  };
}

export default function Dashboard() {
  const { publicKey, connecting, connect, signMessage, error: walletError } = useWallet();
  const [jobId, setJobId] = useState("");
  const [jobIdError, setJobIdError] = useState<string | null>(null);
  const navigate = useNavigate();

  const [initialFilters] = useState(readDashboardFilters);
  const [status, setStatus] = useState(initialFilters.status);
  const [tag, setTag] = useState(initialFilters.tag);
  const [searchQuery, setSearchQuery] = useState(initialFilters.q);
  const [sort, setSort] = useState(initialFilters.sort);
  const [asset, setAsset] = useState(initialFilters.asset);
  const [createdAfter, setCreatedAfter] = useState(initialFilters.createdAfter);
  const [createdBefore, setCreatedBefore] = useState(initialFilters.createdBefore);
  const [sortBy, setSortBy] = useState(initialFilters.sortBy);
  const [sortOrder, setSortOrder] = useState(initialFilters.sortOrder);
  // The input stays responsive while the API only sees the settled value.
  const debouncedSearch = useDebounce(searchQuery, 300);
  const [savedOnly, setSavedOnly] = useState(false);
  const { savedJobs, isSaved, toggle, pendingId, error: savedError } = useSavedJobs();
  const [jobs, setJobs] = useState<JobApi[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [reminders, setReminders] = useState<ReminderApi[]>([]);

  // Proposal application state (issue #63).
  const [applyingJobId, setApplyingJobId] = useState<string | null>(null);
  const [coverLetter, setCoverLetter] = useState("");
  const [proposedRate, setProposedRate] = useState("");
  const [proposalSubmitting, setProposalSubmitting] = useState(false);
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [proposalSuccess, setProposalSuccess] = useState<string | null>(null);

  // Client applicant-review state (issue #63).
  const [viewingApplicantsJobId, setViewingApplicantsJobId] = useState<string | null>(null);
  const [applicants, setApplicants] = useState<Record<string, ProposalApi[]>>({});
  const [loadingApplicants, setLoadingApplicants] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  // Cancelling an unfunded job (issue #81). The confirmation is inline rather
  // than a `window.confirm`, so it is testable and keyboard-accessible.
  const [confirmingCancelId, setConfirmingCancelId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<{ jobId: string; message: string } | null>(
    null,
  );

  // What actually renders: the bookmark list when "Saved only" is on (it is
  // returned complete), otherwise the paginated API list.
  const visibleJobs = savedOnly ? savedJobs : jobs;

  const load = useCallback(
    async (pageToLoad: number, append: boolean, signal?: AbortSignal) => {
      setJobsLoading(true);
      setJobsError(null);
      try {
        const data = await fetchJobs(
          {
            status: status || undefined,
            tag: tag || undefined,
            ...(debouncedSearch.trim() ? { q: debouncedSearch.trim() } : {}),
            ...(sort ? { sort } : {}),
            ...(asset ? { asset } : {}),
            ...(createdAfter ? { createdAfter } : {}),
            ...(createdBefore ? { createdBefore } : {}),
            ...(sortBy ? { sortBy } : {}),
            ...(sortOrder ? { sortOrder } : {}),
            page: pageToLoad,
            limit: PAGE_SIZE,
          },
          signal,
        );
        setJobs((prev) => (append ? [...prev, ...data] : data));
        setHasMore(data.length === PAGE_SIZE);
        setPage(pageToLoad);
      } catch (e) {
        // Ignore aborts from a superseded request (e.g. fast filter changes).
        if (e instanceof DOMException && e.name === "AbortError") return;
        setJobsError(e instanceof Error ? e.message : String(e));
      } finally {
        setJobsLoading(false);
      }
    },
    [
      status,
      tag,
      debouncedSearch,
      sort,
      asset,
      createdAfter,
      createdBefore,
      sortBy,
      sortOrder,
    ],
  );

  // Keep filters in the URL so opening a job and returning (browser back or a
  // shared link) restores the same marketplace view (issue #454).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams();
    const values: Record<(typeof DASHBOARD_FILTER_KEYS)[number], string> = {
      status,
      tag,
      q: searchQuery.trim(),
      sort,
      asset,
      createdAfter,
      createdBefore,
      sortBy,
      sortOrder,
    };
    for (const key of DASHBOARD_FILTER_KEYS) {
      const value = values[key];
      if (value) params.set(key, value);
    }
    const search = params.toString();
    const next = `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next !== current) {
      window.history.replaceState(window.history.state, "", next);
    }
  }, [status, tag, searchQuery, sort, asset, createdAfter, createdBefore, sortBy, sortOrder]);

  useEffect(() => {
    return () => {
      // Keep filter params when navigating to a job so browser Back restores
      // them, but do not leave them behind after the dashboard itself unmounts.
      if (typeof window !== "undefined" && window.location.pathname === "/") {
        const search = window.location.search;
        if (search) {
          window.history.replaceState(
            window.history.state,
            "",
            `${window.location.pathname}${window.location.hash}`,
          );
        }
      }
    };
  }, []);

  function clearFilters() {
    setStatus("");
    setTag("");
    setSearchQuery("");
    setSort("");
    setAsset("");
    setCreatedAfter("");
    setCreatedBefore("");
    setSortBy("");
    setSortOrder("");
    setPage(1);
  }

  function handleLegacySortChange(value: string) {
    setSort(value);
    if (value) {
      setSortBy("");
      setSortOrder("");
    }
  }

  function handleSortByChange(value: string) {
    setSortBy(value);
    if (value) setSort("");
  }

  const activeFilters: Array<{
    key: string;
    label: string;
    onRemove: () => void;
  }> = [];
  if (status) {
    activeFilters.push({
      key: "status",
      label: `Status: ${status}`,
      onRemove: () => setStatus(""),
    });
  }
  if (tag) {
    activeFilters.push({
      key: "tag",
      label: `Skill: ${tagLabel(tag)}`,
      onRemove: () => setTag(""),
    });
  }
  if (searchQuery.trim()) {
    activeFilters.push({
      key: "q",
      label: `Search: ${searchQuery.trim()}`,
      onRemove: () => setSearchQuery(""),
    });
  }
  if (asset) {
    activeFilters.push({
      key: "asset",
      label: `Asset: ${asset}`,
      onRemove: () => setAsset(""),
    });
  }
  if (createdAfter) {
    activeFilters.push({
      key: "createdAfter",
      label: `Created after: ${createdAfter}`,
      onRemove: () => setCreatedAfter(""),
    });
  }
  if (createdBefore) {
    activeFilters.push({
      key: "createdBefore",
      label: `Created before: ${createdBefore}`,
      onRemove: () => setCreatedBefore(""),
    });
  }
  if (sort) {
    activeFilters.push({
      key: "sort",
      label: `Sort: ${sort}`,
      onRemove: () => setSort(""),
    });
  }
  if (sortBy) {
    activeFilters.push({
      key: "sortBy",
      label: `Sort field: ${sortBy}`,
      onRemove: () => setSortBy(""),
    });
  }
  if (sortOrder) {
    activeFilters.push({
      key: "sortOrder",
      label: `Sort direction: ${sortOrder}`,
      onRemove: () => setSortOrder(""),
    });
  }

  const inFlight = useRef<AbortController | null>(null);

  // A new keystroke supersedes whatever request the old query still has in
  // flight, even before the debounce fires; the effect below only aborts when
  // the *settled* query changes.
  useEffect(() => {
    inFlight.current?.abort();
  }, [searchQuery]);

  useEffect(() => {
    const controller = new AbortController();
    inFlight.current = controller;
    void load(1, false, controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!publicKey) {
      setReminders([]);
      return;
    }
    const controller = new AbortController();
    // A failed reminder read must not replace the job list's error state with
    // its own; reminders are a convenience, and the list already reports.
    void fetchReminders(publicKey, controller.signal)
      .then(setReminders)
      .catch(() => {
        if (!controller.signal.aborted) setReminders([]);
      });
    return () => controller.abort();
  }, [publicKey]);

  async function handleToggleApplicants(targetJobId: string) {
    if (viewingApplicantsJobId === targetJobId) {
      setViewingApplicantsJobId(null);
      return;
    }
    setViewingApplicantsJobId(targetJobId);
    setActionMessage(null);
    if (!applicants[targetJobId]) {
      setLoadingApplicants(true);
      try {
        if (!publicKey) throw new Error("Connect your wallet to view applicants");
        const token = await authenticate(publicKey, signMessage);
        const list = await fetchProposals(targetJobId, token);
        setApplicants((prev) => ({ ...prev, [targetJobId]: list }));
      } catch (err) {
        setActionMessage(err instanceof Error ? err.message : "Failed to load proposals");
      } finally {
        setLoadingApplicants(false);
      }
    }
  }

  async function handleApply(e: React.FormEvent, targetJobId: string) {
    e.preventDefault();
    if (!publicKey) {
      await connect();
      return;
    }
    setProposalSubmitting(true);
    setProposalError(null);
    setProposalSuccess(null);
    try {
      const token = await authenticate(publicKey, signMessage);
      await submitProposal(
        targetJobId,
        {
          coverLetter: coverLetter.trim() || undefined,
          proposedRate: proposedRate.trim() ? proposedRate.trim() : undefined,
        },
        token,
      );
      setProposalSuccess("Application submitted successfully!");
      setCoverLetter("");
      setProposedRate("");
      setTimeout(() => {
        setApplyingJobId(null);
        setProposalSuccess(null);
      }, 2000);
    } catch (err) {
      setProposalError(err instanceof Error ? err.message : "Failed to submit proposal");
    } finally {
      setProposalSubmitting(false);
    }
  }

  async function handleCancel(targetJobId: string) {
    if (!publicKey) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const token = await authenticate(publicKey, signMessage);
      await cancelJob(targetJobId, token);
      // Remove it immediately and re-read the list; the API hides CANCELLED
      // jobs by default, so the row must not linger (issue #81).
      setJobs((prev) => prev.filter((entry) => entry.id !== targetJobId));
      setConfirmingCancelId(null);
      void load(1, false);
    } catch (err) {
      setCancelError({
        jobId: targetJobId,
        message: err instanceof Error ? err.message : "Failed to cancel the job",
      });
    } finally {
      setCancelling(false);
    }
  }

  async function handleAssign(targetJobId: string, freelancerAddress: string) {
    if (!publicKey) return;
    setAssigning(true);
    setActionMessage(null);
    try {
      const token = await authenticate(publicKey, signMessage);
      await assignFreelancer(targetJobId, freelancerAddress, token);
      setActionMessage("Freelancer assigned successfully!");
      const updatedList = await fetchProposals(targetJobId, token);
      setApplicants((prev) => ({ ...prev, [targetJobId]: updatedList }));
      void load(1, false);
    } catch (err) {
      setActionMessage(err instanceof Error ? err.message : "Failed to assign freelancer");
    } finally {
      setAssigning(false);
    }
  }

  return (
    <Layout>
      <h1>My Jobs</h1>

      {!publicKey ? (
        <p>
          <button onClick={() => void connect()} disabled={connecting}>
            {connecting ? "Connecting…" : "Connect your wallet"}
          </button>{" "}
          to post or manage jobs.
        </p>
      ) : (
        <p>
          Connected as{" "}
          <AddressField address={publicKey} label="your wallet address" truncate qr />.{" "}
          <Link to={`/profile/${publicKey}`}>View reputation</Link>
        </p>
      )}

      {walletError && (
        <p role="alert" aria-live="assertive" className="alert alert-error">
          {walletError}
        </p>
      )}

      {publicKey && reminders.length > 0 && (
        <section className="reminders">
          <h2>Milestone reminders</h2>
          <ul>
            {reminders.map((reminder) => (
              <li key={`${reminder.jobId}:${reminder.milestoneIndex}`}>
                <span
                  className={
                    reminder.kind === "overdue"
                      ? "badge badge-overdue"
                      : "badge badge-due-soon"
                  }
                >
                  {reminder.kind === "overdue" ? "Overdue" : "Due soon"}
                </span>{" "}
                {reminder.escrowId ? (
                  <Link to={`/jobs/${reminder.escrowId}`}>{reminder.title}</Link>
                ) : (
                  <strong>{reminder.title}</strong>
                )}{" "}
                — milestone {reminder.milestoneIndex + 1}
                {reminder.description ? ` (${reminder.description})` : ""} due{" "}
                <time dateTime={reminder.deadline}>{formatDate(reminder.deadline)}</time>
                {reminder.kind === "overdue"
                  ? " — overdue"
                  : ` — in ${formatRemaining(
                      Math.max(
                        0,
                        Math.floor(
                          (new Date(reminder.deadline).getTime() - Date.now()) / 1000,
                        ),
                      ),
                    )}`}
              </li>
            ))}
          </ul>
        </section>
      )}

      <form
        className="open-job-form"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = jobId.trim();
          if (!trimmed) return;
          const parsed = parseEscrowId(trimmed);
          if (parsed === null) {
            setJobIdError(`"${trimmed}" is not a valid escrow id. Enter a non-negative integer.`);
            return;
          }
          setJobIdError(null);
          navigate(`/jobs/${trimmed}`);
        }}
      >
        <label htmlFor="open-job-input">
          Open a job by on-chain id{" "}
          <input
            id="open-job-input"
            value={jobId}
            onChange={(e) => {
              setJobId(e.target.value);
              setJobIdError(null);
            }}
            placeholder="0"
          />
        </label>{" "}
        <button type="submit">Open</button>
        {jobIdError && (
          <p role="alert" className="alert alert-error">
            {jobIdError}
          </p>
        )}
      </form>

      <h2>All jobs</h2>

      <div style={{ display: "flex", flexWrap: "wrap", gap: "1rem", alignItems: "center", margin: "1rem 0" }}>
        <label>
          Search jobs{" "}
          <input
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search keyword…"
          />
        </label>

        <label htmlFor="filter-status-select">
          Filter by status{" "}
          <select
            id="filter-status-select"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">All</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>

        <label>
          Filter by skill{" "}
          <select value={tag} onChange={(e) => setTag(e.target.value)}>
            <option value="">All skills</option>
            {SKILL_TAGS.map((skill) => (
              <option key={skill.slug} value={skill.slug}>
                {skill.label}
              </option>
            ))}
          </select>
        </label>

        <label htmlFor="filter-asset-select">
          Filter by asset{" "}
          <select
            id="filter-asset-select"
            value={asset}
            onChange={(e) => setAsset(e.target.value)}
          >
            <option value="">All assets</option>
            {ASSET_OPTIONS.map((symbol) => (
              <option key={symbol} value={symbol}>
                {symbol}
              </option>
            ))}
          </select>
        </label>

        <label htmlFor="filter-created-after">
          Created after{" "}
          <input
            id="filter-created-after"
            type="date"
            value={createdAfter}
            onChange={(e) => setCreatedAfter(e.target.value)}
          />
        </label>

        <label htmlFor="filter-created-before">
          Created before{" "}
          <input
            id="filter-created-before"
            type="date"
            value={createdBefore}
            onChange={(e) => setCreatedBefore(e.target.value)}
          />
        </label>

        <label>
          Sort by{" "}
          <select value={sort} onChange={(e) => handleLegacySortChange(e.target.value)}>
            <option value="">Newest first (default)</option>
            <option value="oldest">Oldest first</option>
            <option value="amount_desc">Highest amount</option>
            <option value="amount_asc">Lowest amount</option>
          </select>
        </label>

        <label htmlFor="filter-sort-by">
          Sort field{" "}
          <select
            id="filter-sort-by"
            value={sortBy}
            onChange={(e) => handleSortByChange(e.target.value)}
          >
            <option value="">Default</option>
            {SORT_FIELDS.map((field) => (
              <option key={field.value} value={field.value}>
                {field.label}
              </option>
            ))}
          </select>
        </label>

        <label htmlFor="filter-sort-order">
          Sort direction{" "}
          <select
            id="filter-sort-order"
            value={sortOrder}
            onChange={(e) => setSortOrder(e.target.value)}
          >
            <option value="">Default</option>
            <option value="desc">Descending</option>
            <option value="asc">Ascending</option>
          </select>
        </label>

        {publicKey && (
          <label>
            <input
              type="checkbox"
              checked={savedOnly}
              onChange={(e) => setSavedOnly(e.target.checked)}
            />{" "}
            Saved only ({savedJobs.length})
          </label>
        )}
      </div>

      {activeFilters.length > 0 && (
        <div
          className="active-filters"
          role="region"
          aria-label="Active filters"
          style={{ margin: "0.5rem 0 1rem" }}
        >
          <span>Active filters:</span>{" "}
          <ul
            style={{
              display: "inline-flex",
              flexWrap: "wrap",
              gap: "0.5rem",
              listStyle: "none",
              margin: "0 0.5rem 0 0",
              padding: 0,
            }}
          >
            {activeFilters.map((filter) => (
              <li key={filter.key}>
                <span className="tag">{filter.label}</span>{" "}
                <button
                  type="button"
                  aria-label={`Remove filter: ${filter.label}`}
                  onClick={filter.onRemove}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
          <button type="button" onClick={clearFilters}>
            Clear all filters
          </button>
        </div>
      )}

      {(jobsError || savedError) && (
        <div className="error-state">
          <p role="alert" className="alert alert-error">
            {jobsError ?? savedError}
          </p>
          <button
            type="button"
            className="btn-retry"
            onClick={() => void load(page, false)}
          >
            Retry
          </button>
        </div>
      )}

      {jobsLoading && visibleJobs.length === 0 && <JobListSkeleton />}

      {!jobsLoading && !jobsError && visibleJobs.length === 0 && (
        savedOnly ? (
          <p className="muted" role="status" aria-live="polite">
            No saved jobs yet.
          </p>
        ) : (
          <div className="empty-state card" role="status" aria-live="polite">
            <div className="empty-state-icon" aria-hidden="true">
              📋
            </div>
            <h3>No jobs found.</h3>
            <p className="muted">
              {activeFilters.length > 0
                ? "No jobs match the selected filters. Try broadening or clearing them."
                : "No jobs have been posted yet. Create a new job to get started."}
            </p>
            {activeFilters.length > 0 ? (
              <button type="button" onClick={clearFilters}>
                Clear filters
              </button>
            ) : (
              <Link to="/post" className="btn-primary">
                Post a job →
              </Link>
            )}
          </div>
        )
      )}

      {visibleJobs.length > 0 && (
        <ul className="job-list">
          {visibleJobs.map((job) => {
            const isClient = !!publicKey && job.client?.stellarAddress === publicKey;
            const isOpen = job.status === "CREATED" && !job.freelancer;

            return (
              <li key={job.id} style={{ marginBottom: "1rem" }}>
                <strong>{job.title}</strong> <StatusBadge status={job.status} />
                {job.isVerified && (
                  <> <StatusBadge status={job.verificationSource ?? "Verified Grant"} /></>
                )}
                {job.tags && job.tags.length > 0 && (
                  <>
                    {" "}
                    {job.tags.map((slug) => (
                      <span key={slug} className="tag">
                        {tagLabel(slug)}
                      </span>
                    ))}
                  </>
                )}
                <br />
                <span className="muted">
                  Client:{" "}
                  {job.client?.stellarAddress ? (
                    <AddressField
                      address={job.client.stellarAddress}
                      label="Client address"
                      truncate
                    />
                  ) : (
                    "—"
                  )}{" "}
                  · Total: {String(job.totalAmount)} {job.asset ?? ""}{" "}
                  <FiatEstimate amount={String(job.totalAmount)} asset={job.asset ?? ""} />
                </span>
                <br />
                {job.escrowId !== null && job.escrowId !== undefined ? (
                  <Link to={`/jobs/${job.escrowId}`}>Open job #{String(job.escrowId)}</Link>
                ) : (
                  <span className="muted">Not funded on-chain yet</span>
                )}
                {publicKey && (
                  <>
                    {" "}
                    <button
                      type="button"
                      className={isSaved(job.id) ? "btn-saved" : "btn-save"}
                      aria-pressed={isSaved(job.id)}
                      disabled={pendingId === job.id}
                      onClick={() => void toggle(job)}
                    >
                      {isSaved(job.id) ? "Saved" : "Save"}
                    </button>
                  </>
                )}

                {/* A client can withdraw their own job while it is still
                    unfunded; once an escrow exists, refund/dispute take over
                    (issue #81). */}
                {isClient &&
                  job.status === "CREATED" &&
                  (job.escrowId === null || job.escrowId === undefined) && (
                    <div style={{ marginTop: "0.5rem" }}>
                      {confirmingCancelId === job.id ? (
                        <>
                          <p className="muted" style={{ margin: "0 0 0.5rem" }}>
                            Cancel “{job.title}”? This unfunded job will be withdrawn from
                            the marketplace.
                          </p>
                          <button
                            type="button"
                            className="btn-primary"
                            disabled={cancelling}
                            aria-busy={cancelling}
                            onClick={() => void handleCancel(job.id)}
                          >
                            {cancelling ? "Cancelling…" : "Confirm cancel"}
                          </button>{" "}
                          <button
                            type="button"
                            disabled={cancelling}
                            onClick={() => setConfirmingCancelId(null)}
                          >
                            Keep job
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmingCancelId(job.id);
                            setCancelError(null);
                          }}
                        >
                          Cancel job
                        </button>
                      )}
                      {cancelError?.jobId === job.id && (
                        <p role="alert" className="alert alert-error">
                          {cancelError.message}
                        </p>
                      )}
                    </div>
                  )}

                {/* A freelancer may apply while the job is open and unassigned (#63). */}
                {isOpen && !isClient && (
                  <div style={{ marginTop: "0.5rem" }}>
                    <button
                      className="btn-primary"
                      onClick={() => {
                        setApplyingJobId(applyingJobId === job.id ? null : job.id);
                        setProposalError(null);
                        setProposalSuccess(null);
                      }}
                    >
                      {applyingJobId === job.id ? "Cancel Application" : "Apply"}
                    </button>

                    {applyingJobId === job.id && (
                      <form
                        onSubmit={(e) => void handleApply(e, job.id)}
                        style={{
                          marginTop: "0.5rem",
                          padding: "0.75rem",
                          border: "1px solid var(--border)",
                          borderRadius: "var(--radius)",
                        }}
                      >
                        <h4>Apply for {job.title}</h4>
                        <p>
                          <label>
                            Cover Letter
                            <br />
                            <textarea
                              value={coverLetter}
                              onChange={(e) => setCoverLetter(e.target.value)}
                              placeholder="Describe your qualifications and experience…"
                              minLength={5}
                              rows={3}
                              style={{ width: "100%" }}
                              required
                            />
                          </label>
                        </p>
                        <p>
                          <label>
                            Proposed Rate ({job.asset ?? "USDC"}) (optional)
                            <br />
                            <input
                              type="number"
                              min="0"
                              step="any"
                              value={proposedRate}
                              onChange={(e) => setProposedRate(e.target.value)}
                              placeholder={String(job.totalAmount)}
                            />
                          </label>
                        </p>
                        {proposalError && (
                          <p
                            role="alert"
                            className="alert alert-error"
                            style={{ marginBottom: "0.5rem" }}
                          >
                            {proposalError}
                          </p>
                        )}
                        {proposalSuccess && (
                          <p className="alert" style={{ marginBottom: "0.5rem" }}>
                            {proposalSuccess}
                          </p>
                        )}
                        <button
                          type="submit"
                          disabled={proposalSubmitting}
                          className="btn-primary"
                        >
                          {proposalSubmitting ? "Submitting…" : "Submit Application"}
                        </button>
                      </form>
                    )}
                  </div>
                )}

                {/* The client reviews applicants and assigns one (#63). */}
                {isOpen && isClient && (
                  <div style={{ marginTop: "0.5rem" }}>
                    <button onClick={() => void handleToggleApplicants(job.id)}>
                      {viewingApplicantsJobId === job.id ? "Hide Applicants" : "View Applicants"}
                    </button>

                    {viewingApplicantsJobId === job.id && (
                      <div
                        style={{
                          marginTop: "0.5rem",
                          padding: "0.75rem",
                          border: "1px solid var(--border)",
                          borderRadius: "var(--radius)",
                        }}
                      >
                        <h4>Applicants</h4>
                        {actionMessage && <p className="alert">{actionMessage}</p>}
                        {loadingApplicants && <p>Loading applicants…</p>}
                        {!loadingApplicants &&
                          (!applicants[job.id] || applicants[job.id].length === 0) && (
                            <p className="muted">No proposals submitted yet.</p>
                          )}
                        {!loadingApplicants &&
                          applicants[job.id]?.map((p) => (
                            <div
                              key={p.id}
                              style={{
                                borderBottom: "1px solid var(--border)",
                                padding: "0.5rem 0",
                              }}
                            >
                              <p>
                                <strong>Freelancer:</strong>{" "}
                                {p.freelancer?.stellarAddress ? (
                                  <AddressField
                                    address={p.freelancer.stellarAddress}
                                    label="Freelancer address"
                                    truncate
                                  />
                                ) : (
                                  "—"
                                )}
                              </p>
                              {p.proposedRate && (
                                <p>
                                  <strong>Proposed Rate:</strong> {String(p.proposedRate)}{" "}
                                  {job.asset ?? "USDC"}
                                </p>
                              )}
                              {p.coverLetter && (
                                <p>
                                  <strong>Cover Letter:</strong> {p.coverLetter}
                                </p>
                              )}
                              <p>
                                <strong>Status:</strong>{" "}
                                <span className={`badge badge-${p.status.toLowerCase()}`}>
                                  {p.status}
                                </span>
                              </p>
                              {p.status === "PENDING" && p.freelancer?.stellarAddress && (
                                <button
                                  className="btn-primary"
                                  disabled={assigning}
                                  onClick={() =>
                                    void handleAssign(job.id, p.freelancer!.stellarAddress)
                                  }
                                >
                                  {assigning ? "Assigning…" : "Assign"}
                                </button>
                              )}
                            </div>
                          ))}
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {hasMore && !savedOnly && (
        <button
          disabled={jobsLoading}
          onClick={() => void load(page + 1, true)}
        >
          {jobsLoading ? "Loading…" : "Load more"}
        </button>
      )}

      <p>
        <Link to="/post">Post a new job →</Link> ·{" "}
        <Link to="/freelancers">Browse freelancers directory →</Link>
      </p>
    </Layout>
  );
}
