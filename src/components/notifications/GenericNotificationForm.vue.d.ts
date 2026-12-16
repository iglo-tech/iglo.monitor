import type { DefineComponent } from "vue";
import type { NotificationFormSchema } from "@/components/notifications/notification-form-schemas";

declare const GenericNotificationForm: DefineComponent<{ schema: NotificationFormSchema }>;
export default GenericNotificationForm;
