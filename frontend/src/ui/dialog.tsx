import * as Primitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import type { ComponentProps } from 'react'
import { cn } from './utils'
import { Button } from './button'

export const Dialog = Primitive.Root
export const DialogTrigger = Primitive.Trigger
export const DialogTitle = Primitive.Title
export const DialogClose = Primitive.Close

export function DialogContent({ className, children, ...props }: ComponentProps<typeof Primitive.Content>) {
  return (
    <Primitive.Portal>
      <Primitive.Overlay className="fixed inset-0 z-40 bg-slate-950/35" />
      <Primitive.Content
        aria-describedby={undefined}
        className={cn('fixed z-50 max-h-[85dvh] overflow-auto border bg-background shadow-xl', className)}
        {...props}
      >
        {children}
        <DialogClose asChild>
          <Button aria-label="关闭" size="icon" variant="ghost" className="absolute right-3 top-3">
            <X size={17} />
          </Button>
        </DialogClose>
      </Primitive.Content>
    </Primitive.Portal>
  )
}
