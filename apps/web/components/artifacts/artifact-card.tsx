import type { ArtifactRef } from "@gond/shared";
import { Calculator, ChartColumn, ChevronRight, CodeXml, FileText, Shapes } from "lucide-react";
import { Attachment, AttachmentContent, AttachmentDescription, AttachmentMedia, AttachmentTitle, AttachmentTrigger } from "@/components/ui/attachment";

export const formats = {
  dashboard: { label: "Dashboard", icon: ChartColumn },
  calculator: { label: "Calculator", icon: Calculator },
  markdown: { label: "Document", icon: FileText },
  html: { label: "HTML", icon: CodeXml },
  svg: { label: "SVG", icon: Shapes },
};

export function ArtifactCard({ artifact, open }: { artifact: ArtifactRef; open: (ref: ArtifactRef) => void }) {
  const { label, icon: Icon } = formats[artifact.kind];
  return (
    <Attachment className="w-72 flex-nowrap">
      {!artifact.removed && <AttachmentTrigger aria-label={`Open ${artifact.title}, version ${artifact.revision}`} onClick={() => open(artifact)} />}
      <AttachmentMedia variant="image"><Icon className="size-5 text-tint-ink" /></AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{artifact.title}</AttachmentTitle>
        <AttachmentDescription>{artifact.removed ? "Removed" : `${label} · Version ${artifact.revision}`}</AttachmentDescription>
      </AttachmentContent>
      {!artifact.removed && <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
    </Attachment>
  );
}
