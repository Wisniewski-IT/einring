import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useEinnoteBranches, useEinnoteRepos } from "~/api/hooks";
import type { EinnoteSourceCreateInput } from "~/api/types";
import { GitLabProjectBranchPicker } from "~/components/GitLabProjectBranchPicker";

export function SourceForm({
  backend,
  onSubmit,
  pending,
}: {
  backend: "github" | "gitlab";
  onSubmit: (input: EinnoteSourceCreateInput) => void;
  pending: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [manual, setManual] = useState(false);
  const [owner, setOwner] = useState("");
  const [repo, setRepo] = useState("");
  const [branch, setBranch] = useState("main");
  const [selected, setSelected] = useState<string | null>(null);
  const [pickedBranch, setPickedBranch] = useState<string | null>(null);
  const repos = useEinnoteRepos(!manual);
  const selectedRepo = (repos.data?.repos ?? []).find((r) => r.fullName === selected) ?? null;
  const branches = useEinnoteBranches(
    manual ? null : (selectedRepo?.owner ?? null),
    manual ? null : (selectedRepo?.name ?? null),
  );
  const branchOptions = [
    ...new Set(
      [selectedRepo?.defaultBranch, ...(branches.data?.branches ?? [])].filter(
        (b): b is string => typeof b === "string" && b.length > 0,
      ),
    ),
  ];
  const effectiveBranch = pickedBranch ?? selectedRepo?.defaultBranch ?? null;

  if (backend === "gitlab") {
    return (
      <div className="stack">
        <strong>{t("modules.einnote.gitlabSource")}</strong>
        <GitLabProjectBranchPicker
          pushableOnly
          actionLabel={t("modules.einnote.addSource")}
          actionPending={pending}
          onAction={(selection) =>
            onSubmit({
              backend: "gitlab",
              projectPath: selection.project.pathWithNamespace,
              branch: selection.branch,
            })
          }
        />
      </div>
    );
  }

  if (manual) {
    return (
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit({
            backend: "github",
            owner: owner.trim(),
            repo: repo.trim(),
            branch: branch.trim(),
          });
        }}
      >
        <Label htmlFor={`${id}-owner`} className="sr-only">
          {t("modules.einnote.owner")}
        </Label>
        <Input
          id={`${id}-owner`}
          value={owner}
          onChange={(e) => setOwner(e.target.value)}
          placeholder={t("modules.einnote.owner")}
        />
        <Label htmlFor={`${id}-repo`} className="sr-only">
          {t("modules.einnote.repo")}
        </Label>
        <Input
          id={`${id}-repo`}
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
          placeholder={t("modules.einnote.repo")}
        />
        <Label htmlFor={`${id}-branch`} className="sr-only">
          {t("modules.einnote.branch")}
        </Label>
        <Input
          id={`${id}-branch`}
          value={branch}
          onChange={(e) => setBranch(e.target.value)}
          placeholder={t("modules.einnote.branch")}
        />
        <Button type="submit" disabled={pending || !owner.trim() || !repo.trim() || !branch.trim()}>
          {t("modules.einnote.addSource")}
        </Button>
        <Button type="button" variant="text" onClick={() => setManual(false)}>
          {t("modules.einnote.chooseFromConnection")}
        </Button>
      </form>
    );
  }

  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        if (!selectedRepo || !effectiveBranch) return;
        onSubmit({
          backend: "github",
          owner: selectedRepo.owner,
          repo: selectedRepo.name,
          branch: effectiveBranch,
        });
      }}
    >
      <Select
        value={selected ?? undefined}
        onValueChange={(value) => {
          setSelected(value);
          setPickedBranch(null);
        }}
        disabled={repos.isPending || repos.isError}
      >
        <SelectTrigger aria-label={t("modules.einnote.selectRepository")} className="w-64">
          <SelectValue placeholder={t("modules.einnote.selectRepository")} />
        </SelectTrigger>
        <SelectContent>
          {(repos.data?.repos ?? []).map((r) => (
            <SelectItem key={r.fullName} value={r.fullName}>
              {r.fullName}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={effectiveBranch ?? undefined}
        onValueChange={setPickedBranch}
        disabled={!selectedRepo || branches.isPending}
      >
        <SelectTrigger aria-label={t("modules.einnote.selectBranch")} className="w-40">
          <SelectValue placeholder={t("modules.einnote.selectBranch")} />
        </SelectTrigger>
        <SelectContent>
          {branchOptions.map((b) => (
            <SelectItem key={b} value={b}>
              {b}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button type="submit" disabled={pending || !selectedRepo || !effectiveBranch}>
        {t("modules.einnote.addSource")}
      </Button>
      <Button type="button" variant="text" onClick={() => setManual(true)}>
        {t("modules.einnote.manualEntry")}
      </Button>
      {repos.isError || branches.isError ? (
        <span className="alert alert--danger">{t("modules.einnote.listingError")}</span>
      ) : null}
      {repos.data?.truncated || branches.data?.truncated ? (
        <span className="muted">{t("modules.einnote.listingTruncated")}</span>
      ) : null}
    </form>
  );
}
