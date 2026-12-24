import { Modal } from "bootstrap";
import { onBeforeUnmount } from "vue";

/**
 * Bootstrap ignores a request to open or close a dialog that is still fading. This one remembers the last request and
 * follows it after the fade. The fields are not `#private`, because components call it through a Vue proxy.
 */
class PatientModal extends Modal {
    private isOpen = false;
    private isFading = false;
    private isWanted = false;
    private isDisposing = false;

    constructor(element: HTMLElement) {
        super(element);
        // The events of a dialog inside this one arrive here too.
        const on = (name: string, listener: () => void) => {
            element.addEventListener(name, (event: Event) => {
                if (event.target === element) {
                    listener();
                }
            });
        };
        on("show.bs.modal", () => {
            this.isOpen = true;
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
            this.isOpen = false;
            this.isFading = false;
            if (this.isDisposing) {
                this.release();
            } else if (this.isWanted) {
                super.show();
            }
        });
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

    /** Closes the dialog first: Bootstrap would leave the scroll lock behind, and fail when a fade ends later. */
    override dispose() {
        if (this.isDisposing) {
            return;
        }
        this.isDisposing = true;
        if (this.isOpen) {
            this.hide();
        } else {
            this.release();
        }
    }

    private release() {
        super.dispose();
        // Bootstrap has just cleared every field.
        this.isDisposing = true;
    }
}

// Bootstrap 5.1 calls modal.focus() when it activates the trap after the fade.
// Make only that focus attempt a no-op while a child already owns focus.
// Keep the trap itself, including its Tab handling and fallback to the dialog.
// Call it while a component is mounting: the dialog closes when that component unmounts.
export function createModalPreservingFocus(element: HTMLElement): Modal {
    const preserveChildFocus = (event: FocusEvent) => {
        if (event.target !== element) {
            element.removeAttribute("tabindex");
        }
    };
    const restoreTabIndex = () => {
        element.tabIndex = -1;
    };

    element.addEventListener("show.bs.modal", () => {
        element.addEventListener("focusin", preserveChildFocus);
        element.addEventListener("focusout", restoreTabIndex);
    });
    element.addEventListener("shown.bs.modal", () => {
        element.removeEventListener("focusin", preserveChildFocus);
        element.removeEventListener("focusout", restoreTabIndex);
        restoreTabIndex();
    });
    const modal = new PatientModal(element);
    onBeforeUnmount(() => modal.dispose());
    return modal;
}
