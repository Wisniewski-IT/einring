import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useGitLabBranches, useGitLabProjects } from "~/api/hooks";
import type { GitLabBranch, GitLabProject } from "~/api/types";

export interface GitLabProjectBranchSelection {
  project: GitLabProject;
  branch: string;
}

/**
 * Shared GitLab project/branch browser. `pushableOnly` is the EinNote mode:
 * read-only branches are hidden because source creation requires write access.
 */
export function GitLabProjectBranchPicker({
  pushableOnly = false,
  enabled = true,
  actionLabel,
  actionPending = false,
  onAction,
}: {
  pushableOnly?: boolean;
  enabled?: boolean;
  actionLabel?: string;
  actionPending?: boolean;
  onAction?: (selection: GitLabProjectBranchSelection) => void;
}) {
  const { t } = useTranslation();
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [pickedBranch, setPickedBranch] = useState<string | null>(null);
  const projects = useGitLabProjects(enabled);
  const projectList = useMemo(() => projects.data?.projects ?? [], [projects.data?.projects]);
  const project = projectList.find((p) => p.pathWithNamespace === selectedPath) ?? null;
  const branches = useGitLabBranches(enabled ? (project?.pathWithNamespace ?? null) : null);

  const branchOptions = useMemo(() => {
    const visible = (branches.data?.branches ?? []).filter((branch) =>
      pushableOnly ? branch.canPush === true : true,
    );
    const byName = new Map<string, GitLabBranch>();
    for (const branch of visible) byName.set(branch.name, branch);
    if (project?.defaultBranch && byName.has(project.defaultBranch)) {
      const defaultBranch = byName.get(project.defaultBranch);
      byName.delete(project.defaultBranch);
      return [defaultBranch as GitLabBranch, ...byName.values()];
    }
    return [...byName.values()];
  }, [branches.data?.branches, project?.defaultBranch, pushableOnly]);

  const effectiveBranch =
    pickedBranch && branchOptions.some((branch) => branch.name === pickedBranch)
      ? pickedBranch
      : (branchOptions.find((branch) => branch.default)?.name ?? branchOptions[0]?.name ?? null);

  const selection = project && effectiveBranch ? { project, branch: effectiveBranch } : null;

  return (
    <div className="stack">
      <div className="row">
        <Select
          value={selectedPath ?? undefined}
          onValueChange={(value) => {
            setSelectedPath(value);
            setPickedBranch(null);
          }}
          disabled={!enabled || projects.isPending || projects.isError}
        >
          <SelectTrigger aria-label={t("modules.gitlab.selectProject")} className="w-72">
            <SelectValue placeholder={t("modules.gitlab.selectProject")} />
          </SelectTrigger>
          <SelectContent>
            {projectList.map((p) => (
              <SelectItem key={p.pathWithNamespace} value={p.pathWithNamespace}>
                {p.pathWithNamespace}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={effectiveBranch ?? undefined}
          onValueChange={setPickedBranch}
          disabled={!enabled || !project || branches.isPending || branchOptions.length === 0}
        >
          <SelectTrigger aria-label={t("modules.gitlab.selectBranch")} className="w-48">
            <SelectValue placeholder={t("modules.gitlab.selectBranch")} />
          </SelectTrigger>
          <SelectContent>
            {branchOptions.map((branch) => (
              <SelectItem key={branch.name} value={branch.name}>
                {branch.name}
                {branch.default ? ` · ${t("modules.gitlab.defaultBranchBadge")}` : ""}
                {` · ${branch.canPush ? t("modules.gitlab.pushBadge") : t("modules.gitlab.readOnlyBadge")}`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {onAction ? (
          <Button
            type="button"
            disabled={!selection || actionPending}
            onClick={() => selection && onAction(selection)}
          >
            {actionLabel ?? t("modules.gitlab.choose")}
          </Button>
        ) : null}
      </div>
      {projects.isPending ? <p className="muted">{t("common.loading")}</p> : null}
      {projects.isError || branches.isError ? (
        <p className="alert alert--danger">{t("modules.gitlab.browserError")}</p>
      ) : null}
      {!projects.isPending && !projects.isError && projectList.length === 0 ? (
        <p className="muted">{t("modules.gitlab.projectsEmpty")}</p>
      ) : null}
      {project && !branches.isPending && !branches.isError && branchOptions.length === 0 ? (
        <p className="muted">
          {pushableOnly
            ? t("modules.gitlab.noPushableBranches")
            : t("modules.gitlab.branchesEmpty")}
        </p>
      ) : null}
      {projects.data?.truncated || branches.data?.truncated ? (
        <p className="muted">{t("modules.gitlab.browserTruncated")}</p>
      ) : null}
      {project ? (
        <div className="muted">
          <strong>{project.nameWithNamespace}</strong>
          {` · ${project.pathWithNamespace}`}
          {project.defaultBranch
            ? ` · ${t("modules.gitlab.defaultBranch", { branch: project.defaultBranch })}`
            : ""}
          {" · "}
          <a href={project.webUrl} target="_blank" rel="noreferrer">
            {t("modules.gitlab.openProject")}
          </a>
        </div>
      ) : null}
    </div>
  );
}
