import { Modal } from "bootstrap";

// Bootstrap 5.1 calls modal.focus() when it activates the trap after the fade.
// Make only that focus attempt a no-op while a child already owns focus.
// Keep the trap itself, including its Tab handling and fallback to the dialog.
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
    return new Modal(element);
}
