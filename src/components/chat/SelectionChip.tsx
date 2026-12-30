import { BoxIcon, MousePointer2Icon, XIcon } from "lucide-react"
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from "@/components/ui/attachment"
import type { SelectedTargetDisplay } from "@/types"

export function SelectionChip({
  target: { label, selection, repeatedContext },
  onClear,
}: {
  target: SelectedTargetDisplay
  onClear: () => void
}) {
  const component = selection.kind === "component"
  const scope = component
    ? "App.jsx · 修改所有使用位置"
    : repeatedContext || selection.scope === "all-matching"
      ? "修改将影响此模板的所有实例"
      : "仅修改选中的元素"

  return (
    <Attachment size="sm" className="w-full flex-nowrap">
      <AttachmentMedia>
        {component ? <BoxIcon /> : <MousePointer2Icon />}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle title={label}>{label}</AttachmentTitle>
        <AttachmentDescription title={scope}>{scope}</AttachmentDescription>
      </AttachmentContent>
      <AttachmentActions>
        <AttachmentAction type="button" aria-label="移除引用" onClick={onClear}>
          <XIcon data-icon="inline-start" />
        </AttachmentAction>
      </AttachmentActions>
    </Attachment>
  )
}
