import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function SourceForm({
  onSubmit,
  pending,
}: {
  onSubmit: (input: { owner: string; repo: string; branch: string }) => void;
  pending: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [owner, setOwner] = useState("");
  const [repo, setRepo] = useState("");
  const [branch, setBranch] = useState("main");
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({ owner: owner.trim(), repo: repo.trim(), branch: branch.trim() });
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
    </form>
  );
}
