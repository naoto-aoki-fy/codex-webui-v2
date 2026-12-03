import type { UserInputRequest } from '../codex/client.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { element, setText } from './text-block.ts'

export function mountUserInput(app: AppState, displayedThread: () => string | null | undefined,
  displayed: (request: UserInputRequest) => void,
) {
  const trigger = byId<HTMLButtonElement>('user-input-summary')
  const sidebar = byId<HTMLButtonElement>('sidebar-questions')
  const dialog = byId<HTMLDialogElement>('user-input-dialog')
  const list = byId('user-input-requests')
  const forms = new Map<UserInputRequest, { form: HTMLFormElement; submit: HTMLButtonElement; title: HTMLHeadingElement }>()

  let opener: HTMLButtonElement | undefined
  let openedThread: string | undefined
  for (const button of [trigger, sidebar]) button.onclick = () => {
    const request = [...forms.keys()].find(request => request.params.threadId === displayedThread())
    if (request) open(request, button)
  }

  function open(request: UserInputRequest, source = trigger) {
    if (request.params.threadId !== displayedThread() || dialog.open) return
    const target = forms.get(request)
    if (!target?.form.isConnected) return
    opener = source
    openedThread = request.params.threadId
    if (list.firstElementChild !== target.form) list.prepend(target.form)
    dialog.showModal()
    target.title.focus({ preventScroll: true })
    dialog.scrollTop = 0
    displayed(request)
  }

  function createForm(request: UserInputRequest) {
    const form = element('form', 'user-input-request')
    const title = element('h3')
    title.tabIndex = -1
    form.addEventListener('focusin', () => displayed(request))
    form.append(title)
    const fields = request.params.questions.map(question => {
      const field = element('fieldset')
      const legend = element('legend')
      legend.textContent = question.header || question.question
      field.append(legend)
      if (question.header && question.header !== question.question) {
        const prompt = element('p')
        prompt.textContent = question.question
        field.append(prompt)
      }

      const options = question.options ?? []
      const choice = element('select')
      const text = element('input')
      text.type = question.isSecret ? 'password' : 'text'
      text.autocomplete = 'off'
      const textLabel = element('label', 'settings-field')
      const caption = element('span')
      textLabel.append(caption, text)
      if (options.length) {
        const choiceLabel = element('label', 'settings-field')
        choiceLabel.append('Answer option', choice)
        choice.required = true
        choice.add(new Option('Choose an answer', ''))
        options.forEach((option, index) => {
          const label = option.description ? `${option.label} — ${option.description}` : option.label
          choice.add(new Option(label, String(index)))
        })
        if (question.isOther) choice.add(new Option('None of the above', String(options.length)))
        field.append(choiceLabel)
      }
      function updateText() {
        textLabel.hidden = !!options.length && choice.value === ''
        text.disabled = textLabel.hidden
        text.required = !options.length || (question.isOther && choice.value === String(options.length))
        caption.textContent = text.required ? 'Your answer' : 'Additional details (optional)'
        text.setCustomValidity('')
      }
      choice.onchange = updateText
      updateText()
      text.oninput = () => text.setCustomValidity('')
      field.append(textLabel)
      form.append(field)
      return { question, choice, text }
    })
    const submit = element('button', 'primary')
    submit.type = 'submit'
    submit.textContent = 'Send answers'
    form.append(submit)
    form.onsubmit = event => {
      event.preventDefault()
      if (request.params.threadId !== displayedThread()) return
      const values = new Map<string, { option?: number; text?: string }>()
      for (const { question, choice, text } of fields) {
        if (text.required && !text.value.trim()) {
          text.setCustomValidity('Enter an answer.')
          text.reportValidity()
          return
        }
        values.set(question.id, {
          option: choice.value === '' ? undefined : Number(choice.value),
          text: text.disabled ? undefined : text.value,
        })
      }
      app.answer(request, values)
    }
    const result = { form, submit, title }
    forms.set(request, result)
    return result
  }

  function render() {
    const pending = [...app.requests.values()].filter(request => request.method === 'item/tool/requestUserInput')
    const threadId = displayedThread()
    const current = pending.filter(request => request.params.threadId === threadId)
    const live = new Set(pending)
    let removedFocused = false
    for (const [request, { form }] of forms) {
      const retired = !live.has(request)
      if (retired) {
        removedFocused ||= form.contains(document.activeElement)
        forms.delete(request)
      }
      // Keep the form values in memory when another thread is displayed.
      if (retired || request.params.threadId !== threadId) form.remove()
    }
    sidebar.hidden = trigger.hidden = !current.length
    if (dialog.open && (!current.length || openedThread !== threadId)) {
      dialog.close()
      if (openedThread === threadId) byId(opener === sidebar ? 'threads-heading' : 'title').focus({ preventScroll: true })
    } else if (removedFocused) byId('user-input-heading').focus({ preventScroll: true })
    setText(trigger, current.length === 1 ? '1 pending question request' : `${current.length} pending question requests`)
    for (const request of current) {
      const { form, submit, title } = forms.get(request) ?? createForm(request)
      if (form.parentElement !== list) list.append(form)
      const { threadId, isBlocking } = request.params
      const thread = app.threadLists.displayThread(threadId)?.title ?? threadId
      setText(title, isBlocking ? `${thread} · Waiting for answers` : thread)
      submit.disabled = app.connection !== 'connected'
    }
  }

  return { render, open }
}
