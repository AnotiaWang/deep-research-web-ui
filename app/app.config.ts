export default defineAppConfig({
  ui: {
    colors: {
      primary: 'zinc',
      neutral: 'zinc',
      info: 'blue',
      success: 'teal',
      warning: 'amber',
      error: 'red',
    },
    button: {
      defaultVariants: { color: 'neutral' },
    },
    modal: {
      slots: {
        content: 'bg-[var(--ws-surface)] ring-1 ring-[var(--ws-border-strong)] shadow-xl',
        header: 'border-b border-[var(--ws-border)]',
        footer: 'border-t border-[var(--ws-border)]',
      },
    },
    slideover: {
      slots: {
        content: 'bg-[var(--ws-surface)] ring-1 ring-[var(--ws-border-strong)] shadow-xl',
        header: 'border-b border-[var(--ws-border)]',
        footer: 'border-t border-[var(--ws-border)]',
      },
    },
    drawer: {
      slots: {
        content: 'bg-[var(--ws-surface)] ring-1 ring-[var(--ws-border-strong)]',
      },
    },
    popover: {
      slots: {
        content: 'bg-[var(--ws-surface)] ring-1 ring-[var(--ws-border-strong)] shadow-lg',
      },
    },
  },
})
