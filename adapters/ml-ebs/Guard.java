package panel.uat;

import com.baomidou.dynamic.datasource.DynamicRoutingDataSource;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.context.annotation.Import;
import org.springframework.core.PriorityOrdered;
import org.springframework.beans.factory.SmartInitializingSingleton;

/** Installed only in an isolated launch. Wrap the router before the application captures bootstrap pools. */
@Import(LocalUatFilter.class)
public final class Guard implements BeanPostProcessor, PriorityOrdered, SmartInitializingSingleton {
    private boolean installed;

    public int getOrder() {
        return HIGHEST_PRECEDENCE;
    }

    public Object postProcessAfterInitialization(Object bean, String name) {
        if (bean instanceof DynamicRoutingDataSource routing) {
            LocalUatReadOnly.install(routing.getDataSources());
            installed = true;
        }
        return bean;
    }

    public void afterSingletonsInstantiated() {
        if (!installed) throw new IllegalStateException("Missing read-only routing guard");
        System.out.println("PANEL_READ_ONLY_READY");
    }
}
