import { Modal } from "bootstrap";
import { onBeforeUnmount } from "vue";

/**
 * Bootstrap ignores a request to open or close a dialog that is still fading. This one remembers the last request and
 * follows it after the fade. The fields are not `#private`, because components call it through a Vue proxy.
 */
class PatientModal extends Modal {
    private isFading = false;
    private isWanted = false;
    private isDisposing = false;
    private readonly listeners = new AbortController();
    // Fields of Bootstrap that its types leave out.
    declare private readonly _dialog: HTMLElement;
    declare private readonly _backdrop: { _element: HTMLElement | null };

    constructor(private readonly element: HTMLElement) {
        super(element);
        // Each of them runs before the listeners of the component and of Bootstrap, which come later.
        const on = (name: string, listener: () => void) => {
            element.addEventListener(
                name,
                (event: Event) => {
                    // The events of a dialog inside this one arrive here too.
                    if (event.target === element) {
                        if (this.isDisposing) {
                            event.stopImmediatePropagation();
                        }
                        listener();
                    }
                },
                { signal: this.listeners.signal }
            );
        };
        on("show.bs.modal", () => {
            this.isFading = true;
        });
        on("hide.bs.modal", () => {
            this.isFading = true;
        });
        on("shown.bs.modal", () => {
            this.isFading = false;
            if (!this.isWanted) {
                super.hide();
            }
        });
        on("hidden.bs.modal", () => {
            this.isFading = false;
            // Bootstrap has just removed it, although another dialog can still be open.
            document.body.classList.toggle("modal-open", document.querySelector(".modal-backdrop") !== null);
            if (this.isWanted) {
                super.show();
            }
        });
        // The second click of a double click lands beside the dialog that the first one opens.
        element.addEventListener(
            "click",
            (event) => {
                if (event.target === element && this.isFading) {
                    event.stopImmediatePropagation();
                }
            },
            { signal: this.listeners.signal }
        );
        this.preserveChildFocus();
    }

    override show(relatedTarget?: HTMLElement) {
        if (this.isDisposing) {
            return;
        }
        this.isWanted = true;
        if (!this.isFading) {
            super.show(relatedTarget);
        }
    }

    override hide() {
        this.isWanted = false;
        if (!this.isFading) {
            super.hide();
        }
    }

    override toggle(relatedTarget?: HTMLElement) {
        if (this.isWanted) {
            this.hide();
        } else {
            this.show(relatedTarget);
        }
    }

    /** Closes the dialog at once. Bootstrap alone would leave the scroll lock, and fail when a fade ends later. */
    override dispose() {
        if (this.isDisposing) {
            return;
        }
        this.isDisposing = true;
        this.hide();
        // Bootstrap waits for these events, in this order: the first two end an opening fade, the others a closing one.
        for (const part of [this._backdrop._element, this._dialog, this.element, this._backdrop._element]) {
            part?.dispatchEvent(new Event("transitionend"));
        }
        this.listeners.abort();
        super.dispose();
        // Bootstrap has just cleared every field.
        this.isDisposing = true;
    }

    // Bootstrap 5.1 calls modal.focus() when it activates the trap after the fade.
    // Make only that focus attempt a no-op while a child already owns focus.
    // Keep the trap itself, including its Tab handling and fallback to the dialog.
    private preserveChildFocus() {
        const { element } = this;
        const { signal } = this.listeners;
        const preserve = (event: FocusEvent) => {
            if (event.target !== element) {
                element.removeAttribute("tabindex");
            }
        };
        const restoreTabIndex = () => {
            element.tabIndex = -1;
        };

        element.addEventListener(
            "show.bs.modal",
            () => {
                element.addEventListener("focusin", preserve, { signal });
                element.addEventListener("focusout", restoreTabIndex, { signal });
            },
            { signal }
        );
        element.addEventListener(
            "shown.bs.modal",
            () => {
                element.removeEventListener("focusin", preserve);
                element.removeEventListener("focusout", restoreTabIndex);
                restoreTabIndex();
            },
            { signal }
        );
    }
}

/** Call it while a component is mounting: the dialog closes when that component unmounts. */
export function createModalPreservingFocus(element: HTMLElement): Modal {
    const modal = new PatientModal(element);
    onBeforeUnmount(() => modal.dispose());
    return modal;
}
