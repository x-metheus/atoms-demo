import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

type TemplateConfirmDialogProps = {
  open: boolean
  label: string
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}

export function TemplateConfirmDialog({
  open,
  label,
  onOpenChange,
  onConfirm,
}: TemplateConfirmDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>引用整个模板？</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">
            「{label}
            」来自复用的模板。即使当前只显示一项，修改也会影响所有使用该模板的位置。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>
            引用所有匹配项
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
